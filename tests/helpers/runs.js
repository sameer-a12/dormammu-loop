import { beforeAll, afterAll } from 'vitest';
import { Run } from '../../server/models/run.js';
import { NodeRun } from '../../server/models/nodeRun.js';
import { createQueue, deadLetterQueueName } from '../../server/queue.js';
import { createNodeWorker } from '../../worker/nodeWorker.js';
import { REDIS_TEST, uniqueQueueName, removeQueue } from './redis.js';

const POLL_MS = 20;

export async function waitForRun(runId, { timeoutMs = 4000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const run = await Run.findById(runId).lean();
    if (!run) throw new Error(`waitForRun: run ${runId} not found`);
    if (run.status !== 'running') return run;
    if (Date.now() > deadline) {
      const nodes = await NodeRun.find({ runId }).select({ nodeId: 1, state: 1 }).lean();
      const states = nodes.map((node) => `${node.nodeId}: ${node.state}`).join(', ');
      throw new Error(`waitForRun: run ${runId} did not finish within ${timeoutMs} ms (${states})`);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

export function useTestWorker(redis, { services = {} } = {}) {
  const ctx = { queue: null, deadLetters: null, triggerQueue: null, worker: null, errors: [], failures: [] };

  beforeAll(async () => {
    if (!redis.client) return;
    const name = uniqueQueueName('test-worker');
    const onError = (err) => ctx.errors.push(err);
    ctx.queue = createQueue({ ...REDIS_TEST, name, onError });
    ctx.deadLetters = createQueue({ ...REDIS_TEST, name: deadLetterQueueName(name), onError });
    ctx.triggerQueue = createQueue({ ...REDIS_TEST, name: uniqueQueueName('test-triggers'), onError });
    ctx.worker = createNodeWorker({
      queue: ctx.queue,
      deadLetters: ctx.deadLetters,
      ...REDIS_TEST,
      concurrency: 5,
      services,
      onError: (err) => ctx.errors.push(err),
      onFailed: (job, err) => ctx.failures.push({ jobId: job?.id, error: err }),
    });
    await ctx.worker.waitUntilReady();
  });

  afterAll(async () => {
    if (ctx.worker) await ctx.worker.close();
    if (ctx.queue) await removeQueue(ctx.queue);
    if (ctx.deadLetters) await removeQueue(ctx.deadLetters);
    if (ctx.triggerQueue) await removeQueue(ctx.triggerQueue);
  });

  return ctx;
}
