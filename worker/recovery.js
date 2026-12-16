import { Run } from '../server/models/run.js';
import { NodeRun } from '../server/models/nodeRun.js';
import { hideCredentials } from '../server/db.js';
import { logEntry, pushLog } from '../server/models/logEntry.js';
import { addNodeJob, addDeadLetter, jobIdFor } from '../server/queue.js';
import { prepareWorkflow } from '../shared/engine.js';
import { finalRunStatus } from '../shared/steps.js';
import { NodeState, isFinal } from '../shared/nodeStates.js';
import { triggers as defaultTriggers } from '../shared/triggers/index.js';
import { executors as defaultExecutors } from '../shared/executors/index.js';

export const MAX_RECOVERIES = 3;
export const NEVER_STARTED_AFTER_MS = 5 * 60_000;
export const RECOVERY_INTERVAL_MS = 60_000;

const silentLogger = Object.freeze({ info() {}, warn() {}, error() {} });
const CONDITIONAL = Object.freeze({ upsert: false, runValidators: true });
const RECOVERY_FIELDS = Object.freeze({
  _id: 0,
  nodeId: 1,
  state: 1,
  queuedAt: 1,
  recoveries: 1,
  error: 1,
  attempts: 1,
  finishedAt: 1,
});

function recoveryError(message) {
  return { name: 'RecoveryError', message };
}

function describeError(err) {
  return `${err?.name ?? 'Error'}: ${hideCredentials(err?.message ?? String(err))}`;
}

export function createRecovery({
  queue,
  deadLetters,
  logger = silentLogger,
  registry = defaultExecutors,
  triggers = defaultTriggers,
}) {
  if (!queue) throw new TypeError('createRecovery needs a queue');
  if (!deadLetters) throw new TypeError('createRecovery needs a deadLetters queue');

  async function readNodeRuns(runId) {
    const docs = await NodeRun.find({ runId }).select(RECOVERY_FIELDS).lean();
    return new Map(docs.map((doc) => [doc.nodeId, doc]));
  }

  function hasStarted(graph, triggerId, nodeRuns) {
    for (const id of graph.nodes.keys()) {
      if (!nodeRuns.has(id)) return false;
    }
    const trigger = nodeRuns.get(triggerId);
    return !(trigger.state === NodeState.PENDING && trigger.queuedAt == null);
  }

  async function failRun(runId, error, message) {
    const finishedAt = new Date();
    const result = await Run.updateOne(
      { _id: runId, status: 'running' },
      pushLog({ $set: { status: 'failed', error, finishedAt } }, logEntry('error', message, { at: finishedAt })),
      CONDITIONAL,
    );
    return result.matchedCount === 1;
  }

  function deadLetterOf(runId, node, nodeRun) {
    return {
      runId,
      nodeId: node.id,
      nodeType: node.type,
      error: nodeRun.error,
      attempts: nodeRun.attempts,
      failedAt: nodeRun.finishedAt,
    };
  }

  async function hardGiveUp(runId, node, nodeRun, actions) {
    const meta = { runId, nodeId: node.id };
    const message = `node "${node.id}": gave up after ${MAX_RECOVERIES} recoveries`;
    const line = `recovery: gave up on node "${node.id}" after ${MAX_RECOVERIES} recoveries, run failed`;
    if (!(await failRun(runId, recoveryError(message), line))) return;
    actions.push({ runId: String(runId), nodeId: node.id, action: 'run-given-up' });
    logger.error(`recovery: run ${runId}: ${message}, run failed`, meta);
    if (nodeRun.state !== NodeState.FAILED) return;
    try {
      await addDeadLetter(deadLetters, deadLetterOf(runId, node, nodeRun));
    } catch (err) {
      logger.error(`recovery: node ${node.id}: could not add to the dead-letter queue: ${describeError(err)}`, meta);
    }
  }

  async function giveUpOnNode(runId, node, job, actions) {
    const reason = hideCredentials(job.failedReason || 'no reason given');
    const error = recoveryError(`gave up after ${MAX_RECOVERIES} recoveries: ${reason}`);
    const finishedAt = new Date();
    await NodeRun.updateOne(
      { runId, nodeId: node.id, state: { $in: [NodeState.PENDING, NodeState.RUNNING] } },
      pushLog(
        { $set: { state: NodeState.FAILED, error, lastError: error, finishedAt } },
        logEntry('error', `recovery: gave up after ${MAX_RECOVERIES} recoveries, failed: ${reason}`, {
          at: finishedAt,
        }),
      ),
      CONDITIONAL,
    );
    actions.push({ runId: String(runId), nodeId: node.id, action: 'node-given-up' });
    logger.warn(`recovery: node ${node.id}: gave up after ${MAX_RECOVERIES} recoveries, saved as failed`, {
      runId,
      nodeId: node.id,
    });
  }

  async function recoverFailedJob(runId, node, nodeRun, jobId, actions) {
    const seen = nodeRun.recoveries ?? 0;
    if (seen >= MAX_RECOVERIES && isFinal(nodeRun.state)) {
      await hardGiveUp(runId, node, nodeRun, actions);
      return true;
    }

    const job = await queue.getJob(jobId);
    if (!job) return false;
    const claim = { $inc: { recoveries: 1 } };
    const claimed = await NodeRun.updateOne(
      { runId, nodeId: node.id, recoveries: seen === 0 ? { $in: [0, null] } : seen },
      seen < MAX_RECOVERIES
        ? pushLog(claim, logEntry('warn', `recovery: retrying the failed job (${seen + 1} of ${MAX_RECOVERIES})`))
        : claim,
      CONDITIONAL,
    );
    if (claimed.matchedCount === 0) return false;

    if (seen >= MAX_RECOVERIES) await giveUpOnNode(runId, node, job, actions);

    try {
      await job.retry('failed', { resetAttemptsMade: true });
    } catch (err) {
      logger.error(`recovery: node ${node.id}: could not retry its failed job: ${describeError(err)}`, {
        runId,
        nodeId: node.id,
      });
      return false;
    }
    if (seen < MAX_RECOVERIES) {
      actions.push({ runId: String(runId), nodeId: node.id, action: 'job-retried' });
      logger.warn(`recovery: node ${node.id}: failed job retried (recovery ${seen + 1} of ${MAX_RECOVERIES})`, {
        runId,
        nodeId: node.id,
      });
    }
    return false;
  }

  async function finishIfAllFinal(runId, graph, actions) {
    const nodeRuns = await readNodeRuns(runId);
    const states = [];
    for (const id of graph.nodes.keys()) {
      const nodeRun = nodeRuns.get(id);
      if (!nodeRun || !isFinal(nodeRun.state)) return;
      states.push(nodeRun.state);
    }

    for (const [id, node] of graph.nodes) {
      const nodeRun = nodeRuns.get(id);
      if (nodeRun.state === NodeState.FAILED) await addDeadLetter(deadLetters, deadLetterOf(runId, node, nodeRun));
    }

    const status = finalRunStatus(states);
    const finishedAt = new Date();
    const result = await Run.updateOne(
      { _id: runId, status: 'running' },
      pushLog(
        { $set: { status, finishedAt } },
        logEntry('warn', `recovery: run ${status} (all nodes were final)`, { at: finishedAt }),
      ),
      CONDITIONAL,
    );
    if (result.matchedCount === 0) return;
    actions.push({ runId: String(runId), nodeId: null, action: 'run-finished' });
    logger.warn(`recovery: run ${runId}: ${status} (all nodes were final)`, { runId });
  }

  async function recoverRun(run, actions) {
    const runId = run._id;
    const { graph, triggerId } = prepareWorkflow(run.snapshot, { registry, triggers });
    const nodeRuns = await readNodeRuns(runId);

    if (!hasStarted(graph, triggerId, nodeRuns)) {
      if (Date.now() - run.startedAt.getTime() < NEVER_STARTED_AFTER_MS) return;
      if (await failRun(runId, recoveryError('run never started'), 'recovery: run never started, run failed')) {
        actions.push({ runId: String(runId), nodeId: null, action: 'run-never-started' });
        logger.error(`recovery: run ${runId}: never started, run failed`, { runId });
      }
      return;
    }

    let failedJobs = 0;
    for (const [nodeId, node] of graph.nodes) {
      const nodeRun = nodeRuns.get(nodeId);
      if (nodeRun.queuedAt == null) continue;
      const jobId = jobIdFor(String(runId), nodeId);
      const jobState = await queue.getJobState(jobId);

      if (jobState === 'unknown') {
        if (isFinal(nodeRun.state)) continue;
        await addNodeJob(queue, runId, node);
        await NodeRun.updateOne(
          { runId, nodeId, state: { $in: [NodeState.PENDING, NodeState.RUNNING] } },
          pushLog({}, logEntry('warn', 'recovery: job added again (it was missing)')),
          CONDITIONAL,
        );
        actions.push({ runId: String(runId), nodeId, action: 'job-added' });
        logger.warn(`recovery: node ${nodeId}: job added again (it was missing)`, { runId, nodeId });
        continue;
      }
      if (jobState !== 'failed') continue;

      failedJobs += 1;
      if (await recoverFailedJob(runId, node, nodeRun, jobId, actions)) return;
    }

    if (failedJobs === 0) await finishIfAllFinal(runId, graph, actions);
  }

  async function recoverOnce() {
    const runs = await Run.find({ status: 'running' }).select('snapshot startedAt').lean();
    const actions = [];
    for (const run of runs) {
      try {
        await recoverRun(run, actions);
      } catch (err) {
        logger.error(`recovery: run ${run._id}: ${describeError(err)}`, { runId: run._id });
      }
    }
    return actions;
  }

  return Object.freeze({ recoverOnce });
}

export function startRecoveryLoop({ recoverOnce, intervalMs = RECOVERY_INTERVAL_MS, logger = silentLogger }) {
  if (typeof recoverOnce !== 'function') throw new TypeError('startRecoveryLoop needs a recoverOnce function');

  let current = null;
  let stopped = false;
  let stopping = null;

  async function runPass() {
    try {
      await recoverOnce();
    } catch (err) {
      logger.error(`recovery: pass failed: ${describeError(err)}`);
    }
  }

  function tick() {
    if (stopped || current) return;
    const pass = runPass();
    current = pass;
    pass.then(() => {
      if (current === pass) current = null;
    });
  }

  const timer = setInterval(tick, intervalMs);
  timer.unref();
  tick();

  function stop() {
    if (!stopping) {
      stopped = true;
      clearInterval(timer);
      stopping = Promise.resolve(current).then(() => undefined);
    }
    return stopping;
  }

  return Object.freeze({ stop, isStopped: () => stopped });
}
