import { Worker } from 'bullmq';
import { Run } from '../server/models/run.js';
import { NodeRun } from '../server/models/nodeRun.js';
import { connectDb, disconnectDb, hideCredentials } from '../server/db.js';
import {
  QUEUE_NAME,
  addNodeJob,
  claimAndEnqueue,
  claimSkip,
  createQueue,
  checkRedis,
} from '../server/queue.js';
import { prepareWorkflow } from '../shared/engine.js';
import { decideNode, prepareNode, executeNode, finalRunStatus } from '../shared/steps.js';
import { NodeState, isFinal } from '../shared/nodeStates.js';
import { triggers as defaultTriggers } from '../shared/triggers/index.js';
import { executors as defaultExecutors } from '../shared/executors/index.js';

const silentLogger = Object.freeze({ info() {}, warn() {}, error() {} });
const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const REDIS_TIMEOUT_MS = 5_000;
const SHORT_RUN_ID_LENGTH = 4;

const CONDITIONAL = Object.freeze({ upsert: false, runValidators: true });
const STATE_FIELDS = Object.freeze({ _id: 0, nodeId: 1, state: 1, branch: 1, queuedAt: 1, error: 1 });

async function loadRun(runId) {
  const run = await Run.findById(runId).select('snapshot input').lean();
  if (!run) throw new Error(`run ${runId} not found`);
  return run;
}

async function readStates(runId, graph) {
  const docs = await NodeRun.find({ runId }).select(STATE_FIELDS).lean();
  const nodeRuns = new Map(docs.map(({ nodeId, ...fields }) => [nodeId, fields]));
  for (const id of graph.nodes.keys()) {
    if (!nodeRuns.has(id)) throw new Error(`run ${runId}: NodeRun for node "${id}" is missing`);
  }
  return nodeRuns;
}

async function loadParentOutputs(runId, parentIds, nodeRuns) {
  if (parentIds.length === 0) return;
  const docs = await NodeRun.find({ runId, nodeId: { $in: parentIds } })
    .select({ _id: 0, nodeId: 1, output: 1 })
    .lean();
  for (const { nodeId, output } of docs) nodeRuns.get(nodeId).output = output;
}

export function createJobHandler({
  queue,
  registry = defaultExecutors,
  triggers = defaultTriggers,
  services = {},
}) {
  const fullServices = { logger: silentLogger, sleep: realSleep, ...services };
  const { logger } = fullServices;

  async function runOwnNode(job, run, graph, triggerId, nodeRuns) {
    const { runId, nodeId } = job.data;
    const node = graph.nodes.get(nodeId);

    await loadParentOutputs(runId, graph.parents.get(nodeId), nodeRuns);
    const { input, inputError, parents } = prepareNode(graph, nodeId, {
      triggerId,
      payload: run.input,
      nodeRuns,
    });

    const marked = await NodeRun.updateOne(
      { runId, nodeId, state: { $in: [NodeState.PENDING, NodeState.RUNNING] } },
      { $set: { state: NodeState.RUNNING, startedAt: new Date(), input } },
      CONDITIONAL,
    );
    if (marked.matchedCount === 0) return;
    logger.info(`node ${nodeId}: running`, { runId, nodeId });

    const result = inputError
      ? { ok: false, error: inputError }
      : await executeNode(node, {
          nodeId,
          input,
          parents,
          triggers,
          registry,
          services: fullServices,
          runId,
          attempt: job.attemptsMade + 1,
        });

    const changes = result.ok
      ? { state: NodeState.SUCCESS, output: result.output, branch: result.branch, finishedAt: new Date() }
      : { state: NodeState.FAILED, error: result.error, finishedAt: new Date() };
    const saved = await NodeRun.updateOne(
      { runId, nodeId, state: NodeState.RUNNING },
      { $set: changes },
      CONDITIONAL,
    );
    if (saved.matchedCount === 1) logger.info(`node ${nodeId}: ${changes.state}`, { runId, nodeId });
  }

  async function decideChildren(runId, graph, nodeId) {
    const expanded = new Set();
    let round = [...graph.children.get(nodeId)];

    while (round.length > 0) {
      const nodeRuns = await readStates(runId, graph);
      const next = [];
      const expand = (id) => {
        if (expanded.has(id)) return;
        expanded.add(id);
        next.push(...graph.children.get(id));
      };

      for (const childId of round) {
        const child = nodeRuns.get(childId);
        if (child.state === NodeState.SKIPPED) {
          expand(childId);
          continue;
        }
        if (child.state !== NodeState.PENDING) continue;
        if (child.queuedAt) {
          await addNodeJob(queue, runId, childId);
          continue;
        }
        const decision = decideNode(graph, registry, childId, nodeRuns);
        if (decision === 'start') {
          await claimAndEnqueue(queue, runId, childId);
        } else if (decision === 'skip' && (await claimSkip(runId, childId))) {
          logger.info(`node ${childId}: skipped`, { runId, nodeId: childId });
          expand(childId);
        }
      }
      round = next;
    }
  }

  async function finishRunIfDone(runId) {
    const docs = await NodeRun.find({ runId }).select({ _id: 0, state: 1 }).lean();
    const status = finalRunStatus(docs.map((doc) => doc.state));
    if (status === 'running') return;
    const result = await Run.updateOne(
      { _id: runId, status: 'running' },
      { $set: { status, finishedAt: new Date() } },
      CONDITIONAL,
    );
    if (result.matchedCount === 1) logger.info(`run ${runId}: ${status}`, { runId });
  }

  return async function handleNodeJob(job) {
    const { runId, nodeId } = job.data;
    const run = await loadRun(runId);
    const { graph, triggerId } = prepareWorkflow(run.snapshot, { registry, triggers });
    if (!graph.nodes.has(nodeId)) {
      throw new Error(`run ${runId}: node "${nodeId}" is not in the run's snapshot`);
    }

    const nodeRuns = await readStates(runId, graph);
    if (!isFinal(nodeRuns.get(nodeId).state)) {
      await runOwnNode(job, run, graph, triggerId, nodeRuns);
    }

    await decideChildren(runId, graph, nodeId);
    await finishRunIfDone(runId);
  };
}

function describeError(err) {
  return `${err?.name ?? 'Error'}: ${hideCredentials(err?.message ?? String(err))}`;
}

function logWorkerError(err) {
  console.error(`Worker error: ${describeError(err)}`);
}

function logFailedJob(job, err) {
  console.error(`job ${job?.id ?? '(unknown)'} failed: ${describeError(err)}`);
}

export function createConsoleLogger(out = console) {
  const format = (message, meta) => {
    const runId = meta?.runId == null ? '' : String(meta.runId);
    if (!runId || message.includes(runId)) return message;
    return `${message} (run …${runId.slice(-SHORT_RUN_ID_LENGTH)})`;
  };
  return Object.freeze({
    info: (message, meta) => out.log(format(message, meta)),
    warn: (message, meta) => out.warn(format(message, meta)),
    error: (message, meta) => out.error(format(message, meta)),
  });
}

export function createNodeWorker({
  queue,
  host,
  port,
  concurrency,
  registry,
  triggers,
  services,
  onError = logWorkerError,
  onFailed = logFailedJob,
}) {
  const handler = createJobHandler({ queue, registry, triggers, services });
  const worker = new Worker(queue.name, handler, { connection: { host, port }, concurrency });
  worker.on('error', onError);
  worker.on('failed', onFailed);
  return worker;
}

export async function startWorker({
  mongodbUri,
  serverSelectionTimeoutMS,
  redisHost,
  redisPort,
  redisTimeoutMS = REDIS_TIMEOUT_MS,
  workerConcurrency,
  queueName = QUEUE_NAME,
  services,
}) {
  await connectDb(mongodbUri, { serverSelectionTimeoutMS });

  const queue = createQueue({ host: redisHost, port: redisPort, name: queueName });
  try {
    await checkRedis(queue, { host: redisHost, port: redisPort, timeoutMs: redisTimeoutMS });
  } catch (err) {
    await queue.close().catch(() => {});
    await disconnectDb().catch(() => {});
    throw err;
  }

  const worker = createNodeWorker({
    queue,
    host: redisHost,
    port: redisPort,
    concurrency: workerConcurrency,
    services,
  });

  let stopping = null;
  function stop() {
    stopping ??= worker
      .close()
      .then(() => queue.close())
      .then(() => disconnectDb());
    return stopping;
  }

  return { worker, queue, stop };
}
