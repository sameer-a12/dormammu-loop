import { Worker, UnrecoverableError } from 'bullmq';
import { Run } from '../server/models/run.js';
import { NodeRun } from '../server/models/nodeRun.js';
import { connectDb, disconnectDb, hideCredentials } from '../server/db.js';
import { logEntry, errorText, pushLog } from '../server/models/logEntry.js';
import {
  QUEUE_NAME,
  TRIGGER_QUEUE_NAME,
  deadLetterQueueName,
  addDeadLetter,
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
import { createRecovery, startRecoveryLoop, RECOVERY_INTERVAL_MS } from './recovery.js';
import { createCronWorker } from './cronWorker.js';
import { createRecordService } from '../server/services/recordService.js';
import { createHttpClient } from '../server/services/httpClient.js';
import { createEmailService, smtpTransportOptions } from '../server/services/emailService.js';

const silentLogger = Object.freeze({ info() {}, warn() {}, error() {} });
const alreadyWaited = async () => {};

export const NODE_TIMEOUT_MS = 60_000;
const REDIS_TIMEOUT_MS = 5_000;
const SHORT_RUN_ID_LENGTH = 4;

const CONDITIONAL = Object.freeze({ upsert: false, runValidators: true });
const STATE_FIELDS = Object.freeze({ _id: 0, nodeId: 1, state: 1, branch: 1, queuedAt: 1, error: 1 });
const DEAD_LETTER_FIELDS = Object.freeze({ _id: 0, state: 1, error: 1, attempts: 1, finishedAt: 1 });

async function loadRun(runId) {
  const run = await Run.findById(runId).select('snapshot input').lean();
  if (!run) throw new UnrecoverableError(`run ${runId} not found`);
  return run;
}

async function readStates(runId, graph) {
  const docs = await NodeRun.find({ runId }).select(STATE_FIELDS).lean();
  const nodeRuns = new Map(docs.map(({ nodeId, ...fields }) => [nodeId, fields]));
  for (const id of graph.nodes.keys()) {
    if (!nodeRuns.has(id)) throw new UnrecoverableError(`run ${runId}: NodeRun for node "${id}" is missing`);
  }
  return nodeRuns;
}

function attemptError({ name, message }) {
  const err = new Error(message);
  err.name = name;
  return err;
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
  deadLetters,
  registry = defaultExecutors,
  triggers = defaultTriggers,
  services = {},
  nodeTimeoutMs = NODE_TIMEOUT_MS,
}) {
  if (!deadLetters) throw new TypeError('createJobHandler needs a deadLetters queue');
  const fullServices = { logger: silentLogger, sleep: alreadyWaited, ...services };
  const { logger } = fullServices;

  async function runOwnNode(job, run, graph, triggerId, nodeRuns) {
    const { runId, nodeId } = job.data;
    const node = graph.nodes.get(nodeId);
    const attempt = job.attemptsMade + 1;
    const maxAttempts = job.opts?.attempts ?? 1;
    const isLastAttempt = attempt >= maxAttempts;
    const attemptLabel = `attempt ${attempt} of ${maxAttempts}`;

    await loadParentOutputs(runId, graph.parents.get(nodeId), nodeRuns);
    const { input, inputError, parents } = prepareNode(graph, nodeId, {
      triggerId,
      payload: run.input,
      nodeRuns,
    });

    const startedAt = new Date();
    const marked = await NodeRun.updateOne(
      { runId, nodeId, state: { $in: [NodeState.PENDING, NodeState.RUNNING] } },
      pushLog(
        { $set: { state: NodeState.RUNNING, startedAt, input } },
        logEntry('info', `${attemptLabel} started`, { at: startedAt }),
      ),
      CONDITIONAL,
    );
    if (marked.matchedCount === 0) return null;
    logger.info(`node ${nodeId}: running`, { runId, nodeId });

    const result = inputError
      ? { ok: false, error: inputError, retryable: false }
      : await executeNode(node, {
          nodeId,
          input,
          parents,
          triggers,
          registry,
          services: fullServices,
          runId,
          attempt,
          timeoutMs: nodeTimeoutMs,
        });

    if (!result.ok && result.retryable && !isLastAttempt) {
      const kept = await NodeRun.updateOne(
        { runId, nodeId, state: NodeState.RUNNING },
        pushLog(
          { $set: { attempts: attempt, lastError: result.error } },
          logEntry('warn', `${attemptLabel} failed, retrying: ${errorText(result.error)}`),
        ),
        CONDITIONAL,
      );
      if (kept.matchedCount === 1) throw attemptError(result.error);
      return null;
    }

    const finishedAt = new Date();
    const changes = result.ok
      ? {
          state: NodeState.SUCCESS,
          output: result.output,
          branch: result.branch,
          attempts: attempt,
          finishedAt,
        }
      : {
          state: NodeState.FAILED,
          error: result.error,
          lastError: result.error,
          attempts: attempt,
          finishedAt,
        };
    const line = result.ok
      ? logEntry('info', 'success', { at: finishedAt, output: result.output })
      : logEntry('error', `failed: ${errorText(result.error)}`, { at: finishedAt });
    const saved = await NodeRun.updateOne(
      { runId, nodeId, state: NodeState.RUNNING },
      pushLog({ $set: changes }, line),
      CONDITIONAL,
    );
    if (saved.matchedCount === 0) return null;
    logger.info(`node ${nodeId}: ${changes.state}`, { runId, nodeId });
    return changes;
  }

  async function fileDeadLetter(runId, node, startState, saved) {
    let final = saved;
    if (!final) {
      if (startState === NodeState.SUCCESS || startState === NodeState.SKIPPED) return;
      final = await NodeRun.findOne({ runId, nodeId: node.id }).select(DEAD_LETTER_FIELDS).lean();
    }
    if (final?.state !== NodeState.FAILED) return;
    await addDeadLetter(deadLetters, {
      runId,
      nodeId: node.id,
      nodeType: node.type,
      error: final.error,
      attempts: final.attempts,
      failedAt: final.finishedAt,
    });
    if (saved) logger.warn(`node ${node.id}: added to the dead-letter queue`, { runId, nodeId: node.id });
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
          await addNodeJob(queue, runId, graph.nodes.get(childId));
          continue;
        }
        const decision = decideNode(graph, registry, childId, nodeRuns);
        if (decision === 'start') {
          await claimAndEnqueue(queue, runId, graph.nodes.get(childId));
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
    const finishedAt = new Date();
    const level = status === 'success' ? 'info' : 'error';
    const result = await Run.updateOne(
      { _id: runId, status: 'running' },
      pushLog({ $set: { status, finishedAt } }, logEntry(level, `run ${status}`, { at: finishedAt })),
      CONDITIONAL,
    );
    if (result.matchedCount === 1) logger.info(`run ${runId}: ${status}`, { runId });
  }

  return async function handleNodeJob(job) {
    const { runId, nodeId } = job.data;
    const run = await loadRun(runId);
    const { graph, triggerId } = prepareWorkflow(run.snapshot, { registry, triggers });
    if (!graph.nodes.has(nodeId)) {
      throw new UnrecoverableError(`run ${runId}: node "${nodeId}" is not in the run's snapshot`);
    }

    const nodeRuns = await readStates(runId, graph);
    const startState = nodeRuns.get(nodeId).state;
    const saved = isFinal(startState) ? null : await runOwnNode(job, run, graph, triggerId, nodeRuns);

    await fileDeadLetter(runId, graph.nodes.get(nodeId), startState, saved);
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
  const id = job?.id ?? '(unknown)';
  const attempts = job?.opts?.attempts ?? 1;
  const retrying = job != null && job.attemptsMade < attempts && err?.name !== 'UnrecoverableError';
  if (retrying) {
    console.error(`job ${id}: attempt ${job.attemptsMade} of ${attempts} failed, retrying: ${describeError(err)}`);
  } else {
    console.error(`job ${id} failed, final: ${describeError(err)}`);
  }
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
  deadLetters,
  host,
  port,
  concurrency,
  registry,
  triggers,
  services,
  nodeTimeoutMs,
  onError = logWorkerError,
  onFailed = logFailedJob,
}) {
  const handler = createJobHandler({ queue, deadLetters, registry, triggers, services, nodeTimeoutMs });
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
  triggerQueueName = TRIGGER_QUEUE_NAME,
  recoveryIntervalMS = RECOVERY_INTERVAL_MS,
  allowLocalHttp = false,
  smtp = null,
  services,
  manageDb = true,
}) {
  if (manageDb) await connectDb(mongodbUri, { serverSelectionTimeoutMS });

  const queue = createQueue({ host: redisHost, port: redisPort, name: queueName });
  try {
    await checkRedis(queue, { host: redisHost, port: redisPort, timeoutMs: redisTimeoutMS });
  } catch (err) {
    await queue.close().catch(() => {});
    if (manageDb) await disconnectDb().catch(() => {});
    throw err;
  }

  const deadLetters = createQueue({ host: redisHost, port: redisPort, name: deadLetterQueueName(queueName) });
  const worker = createNodeWorker({
    queue,
    deadLetters,
    host: redisHost,
    port: redisPort,
    concurrency: workerConcurrency,
    services: {
      db: createRecordService(),
      http: createHttpClient({ allowLocalHttp }),
      ...(smtp ? { email: createEmailService({ from: smtp.from, transport: smtpTransportOptions(smtp) }) } : {}),
      ...services,
    },
  });

  const logger = services?.logger;
  const cronWorker = createCronWorker({
    triggerQueueName,
    queue,
    host: redisHost,
    port: redisPort,
    logger,
    onError: logWorkerError,
    onFailed: logFailedJob,
  });

  const { recoverOnce } = createRecovery({ queue, deadLetters, logger });
  const recovery = startRecoveryLoop({ recoverOnce, intervalMs: recoveryIntervalMS, logger });

  let stopping = null;
  function stop() {
    stopping ??= recovery
      .stop()
      .then(() => cronWorker.close())
      .then(() => worker.close())
      .then(() => queue.close())
      .then(() => deadLetters.close())
      .then(() => (manageDb ? disconnectDb() : undefined));
    return stopping;
  }

  return { worker, cronWorker, queue, deadLetters, recovery, stop };
}
