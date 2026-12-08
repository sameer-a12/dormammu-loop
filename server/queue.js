import { Queue } from 'bullmq';
import { NodeRun } from './models/nodeRun.js';
import { NodeState } from '../shared/nodeStates.js';

export const QUEUE_NAME = 'node-runs';
export const JOB_NAME = 'run-node';

export const jobOptions = Object.freeze({
  attempts: 1,
  removeOnComplete: Object.freeze({ count: 1000 }),
  removeOnFail: Object.freeze({ count: 5000 }),
});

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

export function addNodeJob(queue, runId, nodeId) {
  const id = String(runId);
  return queue.add(JOB_NAME, { runId: id, nodeId }, { ...jobOptions, jobId: jobIdFor(id, nodeId) });
}

function unclaimed(runId, nodeId) {
  return { runId, nodeId, state: NodeState.PENDING, queuedAt: null };
}

export async function claimAndEnqueue(queue, runId, nodeId) {
  const result = await NodeRun.updateOne(
    unclaimed(runId, nodeId),
    { $set: { queuedAt: new Date() } },
    { upsert: false, runValidators: true },
  );
  if (result.matchedCount === 0) return false;
  await addNodeJob(queue, runId, nodeId);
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
