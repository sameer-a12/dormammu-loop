import { Queue } from 'bullmq';
import { NodeRun } from './models/nodeRun.js';
import { NodeState } from '../shared/nodeStates.js';
import { attemptsFor } from '../shared/retries.js';

export const QUEUE_NAME = 'node-runs';
export const JOB_NAME = 'run-node';
export const DLQ_JOB_NAME = 'dead-node';

export function deadLetterQueueName(name) {
  return `${name}-dlq`;
}

export const DLQ_NAME = deadLetterQueueName(QUEUE_NAME);

export const jobOptions = Object.freeze({
  removeOnComplete: Object.freeze({ count: 1000 }),
  removeOnFail: Object.freeze({ count: 5000 }),
});

export const BACKOFF = Object.freeze({ type: 'exponential', delay: 1000, jitter: 0.5 });

function delayFor(node) {
  const ms = node?.config?.ms;
  return node?.type === 'delay' && Number.isInteger(ms) && ms > 0 ? ms : 0;
}

export function jobOptionsFor(node) {
  const options = { ...jobOptions, attempts: attemptsFor(node), backoff: { ...BACKOFF } };
  const delay = delayFor(node);
  if (delay > 0) options.delay = delay;
  return options;
}

function logQueueError(err) {
  console.error(`Redis queue error: ${err?.message ?? String(err)}`);
}

export function createQueue({ host, port, name = QUEUE_NAME, failFast = false, onError = logQueueError }) {
  const connection = failFast ? { host, port, enableOfflineQueue: false } : { host, port };
  const queue = new Queue(name, { connection });
  queue.on('error', onError);
  return queue;
}

export class RedisConnectError extends Error {
  constructor(host, port, reason) {
    super(`could not connect to Redis at ${host}:${port} (${reason}). Is Memurai running? net start memurai`);
    this.name = 'RedisConnectError';
  }
}

export async function checkRedis(queue, { host, port, timeoutMs }) {
  let lastError = null;
  let timer = null;
  const remember = (err) => {
    lastError = err;
  };
  queue.on('error', remember);
  try {
    await Promise.race([
      queue.waitUntilReady(),
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
      }),
    ]);
  } catch (err) {
    throw new RedisConnectError(host, port, lastError?.message || err?.message || String(err));
  } finally {
    clearTimeout(timer);
    queue.off('error', remember);
  }
}

export function jobIdFor(runId, nodeId) {
  return `${runId}-${nodeId}`;
}

export function addNodeJob(queue, runId, node) {
  const id = String(runId);
  return queue.add(JOB_NAME, { runId: id, nodeId: node.id }, { ...jobOptionsFor(node), jobId: jobIdFor(id, node.id) });
}

export function addDeadLetter(deadLetters, { runId, nodeId, nodeType, error, attempts, failedAt }) {
  const id = String(runId);
  return deadLetters.add(
    DLQ_JOB_NAME,
    { runId: id, nodeId, nodeType, error, attempts, failedAt: failedAt.toISOString() },
    { jobId: jobIdFor(id, nodeId) },
  );
}

function unclaimed(runId, nodeId) {
  return { runId, nodeId, state: NodeState.PENDING, queuedAt: null };
}

export async function claimAndEnqueue(queue, runId, node) {
  const result = await NodeRun.updateOne(
    unclaimed(runId, node.id),
    { $set: { queuedAt: new Date() } },
    { upsert: false, runValidators: true },
  );
  if (result.matchedCount === 0) return false;
  await addNodeJob(queue, runId, node);
  return true;
}

export async function claimSkip(runId, nodeId) {
  const result = await NodeRun.updateOne(
    unclaimed(runId, nodeId),
    { $set: { state: NodeState.SKIPPED, finishedAt: new Date() } },
    { upsert: false, runValidators: true },
  );
  return result.matchedCount === 1;
}
