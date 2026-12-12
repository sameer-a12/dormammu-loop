import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../../server/config.js';
import { connectDb, disconnectDb, hideCredentials } from '../../server/db.js';
import { createQueue, checkRedis, jobIdFor, QUEUE_NAME } from '../../server/queue.js';
import { createWorkflow, updateWorkflow, listWorkflows } from '../../server/services/workflowService.js';
import { startRun } from '../../server/services/runService.js';
import { Run } from '../../server/models/run.js';
import { NodeRun } from '../../server/models/nodeRun.js';
import { RECOVERY_INTERVAL_MS } from '../../worker/recovery.js';

const root = fileURLToPath(new URL('../..', import.meta.url));

const DELAY_MS = 15_000;
const REDIS_TIMEOUT_MS = 5_000;
const WORKER_READY_MS = 30_000;
const DELAYED_WAIT_MS = 30_000;
const RUN_MARGIN_MS = 45_000;
const PAUSE_BEFORE_RESTART_MS = 2_000;
const CHILD_EXIT_MS = 5_000;
const POLL_MS = 250;

const DEMO_WORKFLOW = Object.freeze({
  name: 'Kill-the-worker demo',
  description: 'Used by npm run demo:kill. Manual -> Delay 15 s -> Transform.',
  nodes: [
    { id: 'start', type: 'manual' },
    { id: 'wait', type: 'delay', config: { ms: DELAY_MS } },
    { id: 'done', type: 'transform', config: { mapping: { orderId: 'orderId' }, set: { finished: true } } },
  ],
  edges: [
    { source: 'start', target: 'wait' },
    { source: 'wait', target: 'done' },
  ],
});

const SCENARIOS = Object.freeze({ crash: 'crash', 'lost-job': 'lost-job' });

const startedAt = Date.now();
const children = new Set();
let queue = null;
let dbConnected = false;
let cleaning = null;
let interrupted = false;

function seconds(ms) {
  return (ms / 1000).toFixed(1).padStart(5);
}

function log(message) {
  console.log(`[${seconds(Date.now() - startedAt)} s] ${message}`);
}

function since(date) {
  return date ? `${seconds(new Date(date).getTime() - startedAt)} s` : '      -';
}

function describeError(err) {
  return `${err?.name ?? 'Error'}: ${hideCredentials(err?.message ?? String(err))}`;
}

function pause(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(check, { timeoutMs, what }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs / 1000} s waiting for ${what}`);
    await pause(POLL_MS);
  }
}

function pipeLines(stream, label, onLine) {
  createInterface({ input: stream }).on('line', (line) => {
    log(`[${label}] ${line}`);
    onLine?.(line);
  });
}

function hasExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

function startWorkerProcess(label) {
  const child = spawn(process.execPath, ['worker/index.js'], {
    cwd: root,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  child.once('exit', () => children.delete(child));

  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} was not ready within ${WORKER_READY_MS / 1000} s`)), WORKER_READY_MS);
    pipeLines(child.stdout, label, (line) => {
      if (line.startsWith('Worker ready')) {
        clearTimeout(timer);
        resolve();
      }
    });
    pipeLines(child.stderr, label);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`${label} exited with code ${code} before it was ready`));
    });
  });

  log(`demo: ${label} started (pid ${child.pid})`);
  return { child, ready, label };
}

async function killWorkerProcess({ child, label }) {
  if (hasExited(child)) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  child.kill();
  await Promise.race([exited, pause(CHILD_EXIT_MS)]);
  log(`demo: ${label} is gone`);
}

function cleanup() {
  cleaning ??= (async () => {
    for (const child of children) {
      if (!hasExited(child)) child.kill();
    }
    if (queue) await queue.close().catch(() => {});
    if (dbConnected) await disconnectDb().catch(() => {});
  })();
  return cleaning;
}

process.on('exit', () => {
  for (const child of children) {
    if (!hasExited(child)) child.kill();
  }
});

process.once('SIGINT', async () => {
  interrupted = true;
  log('demo: Ctrl+C, stopping the child workers and cleaning up');
  await cleanup();
  process.exit(130);
});

async function saveDemoWorkflow() {
  const existing = (await listWorkflows()).find((workflow) => workflow.name === DEMO_WORKFLOW.name);
  if (existing) return updateWorkflow(String(existing._id), DEMO_WORKFLOW);
  return createWorkflow(DEMO_WORKFLOW);
}

async function nodeRuns(runId) {
  const docs = await NodeRun.find({ runId }).lean();
  const order = DEMO_WORKFLOW.nodes.map((node) => node.id);
  return docs.sort((a, b) => order.indexOf(a.nodeId) - order.indexOf(b.nodeId));
}

async function printTimeline(runId) {
  log('demo: timeline (seconds since the demo started)');
  for (const node of await nodeRuns(runId)) {
    console.log(
      `           ${node.nodeId.padEnd(6)} ${node.state.padEnd(8)}` +
        ` queued ${since(node.queuedAt)}   started ${since(node.startedAt)}   finished ${since(node.finishedAt)}`,
    );
  }
}

async function printStates(runId) {
  const states = (await nodeRuns(runId)).map((node) => `${node.nodeId}: ${node.state}`).join(', ');
  log(`demo: node states: ${states}`);
}

async function runStatus(runId) {
  return (await Run.findById(runId).select('status').lean())?.status;
}

async function waitForDelayedJob(runId) {
  const jobId = jobIdFor(String(runId), 'wait');
  await waitUntil(async () => (await queue.getJobState(jobId)) === 'delayed', {
    timeoutMs: DELAYED_WAIT_MS,
    what: 'the job of "wait" to be delayed',
  });
  log(`demo: node "wait" is pending and its job is "delayed" in Redis (due in ${DELAY_MS / 1000} s)`);
  return jobId;
}

async function waitForRunEnd(runId, timeoutMs) {
  const status = await waitUntil(
    async () => {
      const current = await runStatus(runId);
      return current === 'running' ? null : current;
    },
    { timeoutMs, what: 'the run to finish' },
  );
  log(`demo: run finished with status "${status}"`);
  if (status !== 'success') throw new Error(`the run ended "${status}", expected "success"`);
}

async function crashScenario(runId, worker1) {
  const jobId = await waitForDelayedJob(runId);

  log('demo: killing worker 1 (hard kill, like a crash)');
  await killWorkerProcess(worker1);
  log(`demo: after the kill: run "${await runStatus(runId)}", job of "wait" "${await queue.getJobState(jobId)}"`);

  await pause(PAUSE_BEFORE_RESTART_MS);
  const worker2 = startWorkerProcess('worker 2');
  await worker2.ready;

  await waitForRunEnd(runId, DELAY_MS + RUN_MARGIN_MS);
  await killWorkerProcess(worker2);
  await printTimeline(runId);
  log('lesson: the wait lived in Redis, so killing the worker lost nothing');
}

async function lostJobScenario(runId, worker1) {
  const jobId = await waitForDelayedJob(runId);

  const job = await queue.getJob(jobId);
  await job.remove();
  log(`demo: removed the job of "wait" from Redis (job state now "${await queue.getJobState(jobId)}")`);
  log("demo: job removed, waiting for the worker's next recovery pass (at most 60 s)");

  await waitForRunEnd(runId, RECOVERY_INTERVAL_MS + DELAY_MS + RUN_MARGIN_MS);
  await killWorkerProcess(worker1);
  await printTimeline(runId);

  const wait = (await nodeRuns(runId)).find((node) => node.nodeId === 'wait');
  const waited = (new Date(wait.finishedAt).getTime() - new Date(wait.queuedAt).getTime()) / 1000;
  log(`demo: "wait" took ${waited.toFixed(1)} s from its claim to its end: the re-added job waited the full ${DELAY_MS / 1000} s again`);
  log('lesson: recovery saw a claimed node with no job and added it again');
}

async function main() {
  const scenario = SCENARIOS[process.argv[2] ?? 'crash'];
  if (!scenario) {
    console.error('usage: npm run demo:kill            (kill the worker during a Delay)');
    console.error('       npm run demo:kill -- lost-job (remove the Delay job, recovery adds it again)');
    process.exitCode = 1;
    return;
  }

  const config = loadConfig();
  await connectDb(config.mongodbUri);
  dbConnected = true;
  queue = createQueue({ host: config.redisHost, port: config.redisPort, failFast: true });
  await checkRedis(queue, { host: config.redisHost, port: config.redisPort, timeoutMs: REDIS_TIMEOUT_MS });
  log(`demo: connected to MongoDB and to Redis at ${config.redisHost}:${config.redisPort}`);

  const others = await queue.getWorkersCount();
  if (others > 0) {
    throw new Error(`${others} worker(s) already listen on "${QUEUE_NAME}": stop your npm run worker first`);
  }

  const workflow = await saveDemoWorkflow();
  log(`demo: scenario "${scenario}", workflow "${workflow.name}" (Manual -> Delay ${DELAY_MS / 1000} s -> Transform)`);

  const worker1 = startWorkerProcess('worker 1');
  await worker1.ready;

  const { run } = await startRun(String(workflow._id), { orderId: 'DEMO-1' }, { queue });
  const runId = run._id;
  log(`demo: run ${runId} started`);

  try {
    if (scenario === SCENARIOS.crash) await crashScenario(runId, worker1);
    else await lostJobScenario(runId, worker1);
  } catch (err) {
    if (!interrupted) await printStates(runId).catch(() => {});
    throw err;
  }
}

main()
  .catch((err) => {
    if (interrupted) return;
    log(`demo failed: ${describeError(err)}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (!interrupted) await cleanup();
  });
