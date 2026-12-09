import { describe, it, expect, vi, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { NodeRun } from '../server/models/nodeRun.js';
import { JOB_NAME, createQueue, deadLetterQueueName, jobIdFor } from '../server/queue.js';
import { createWorkflow } from '../server/services/workflowService.js';
import { startRun } from '../server/services/runService.js';
import { createNodeWorker, createConsoleLogger } from '../worker/nodeWorker.js';
import { useMemoryMongo } from './helpers/memoryMongo.js';
import { useRedis, REDIS_TEST, uniqueQueueName, removeQueue } from './helpers/redis.js';
import { waitForRun } from './helpers/runs.js';

useMemoryMongo();
useRedis();

afterEach(() => {
  vi.restoreAllMocks();
});

const BARRIER_TIMEOUT_MS = 3000;
const WAIT_TIMEOUT_MS = 3000;

const parallelDelays = {
  nodes: [
    { id: 'start', type: 'manual' },
    { id: 'slowA', type: 'delay', config: { ms: 1 } },
    { id: 'slowB', type: 'delay', config: { ms: 1 } },
    { id: 'join', type: 'merge' },
  ],
  edges: [
    { source: 'start', target: 'slowA' },
    { source: 'start', target: 'slowB' },
    { source: 'slowA', target: 'join' },
    { source: 'slowB', target: 'join' },
  ],
};

const singleDelay = {
  nodes: [
    { id: 'start', type: 'manual' },
    { id: 'hold', type: 'delay', config: { ms: 1 } },
  ],
  edges: [{ source: 'start', target: 'hold' }],
};

const oneRetry = {
  nodes: [
    { id: 'start', type: 'manual' },
    { id: 'flaky', type: 'flaky', config: { failTimes: 1, retries: 1 } },
  ],
  edges: [{ source: 'start', target: 'flaky' }],
};

const alwaysFails = {
  nodes: [
    { id: 'start', type: 'manual' },
    { id: 'flaky', type: 'flaky', config: { failTimes: 99, retries: 0 } },
  ],
  edges: [{ source: 'start', target: 'flaky' }],
};

function delayed(ms) {
  return {
    nodes: [
      { id: 'start', type: 'manual' },
      { id: 'wait', type: 'delay', config: { ms } },
    ],
    edges: [{ source: 'start', target: 'wait' }],
  };
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not happen within ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function createBarrier(parties) {
  let arrived = 0;
  let open;
  const opened = new Promise((resolve) => {
    open = resolve;
  });
  return async function arrive() {
    arrived += 1;
    if (arrived === parties) open();
    await withTimeout(opened, BARRIER_TIMEOUT_MS, `barrier: ${parties} arrivals`);
  };
}

function signal() {
  let fire;
  const fired = new Promise((resolve) => {
    fire = resolve;
  });
  return { fire, fired };
}

async function startTestRun(workflow, queue) {
  const saved = await createWorkflow({ name: 'worker test', ...workflow });
  const { run } = await startRun(String(saved._id), null, { queue });
  return run._id;
}

function deadLettersFor(name, onError) {
  return createQueue({ ...REDIS_TEST, name: deadLetterQueueName(name), onError });
}

function testWorker(queue, deadLetters, { concurrency, services, errors }) {
  return createNodeWorker({
    queue,
    deadLetters,
    ...REDIS_TEST,
    concurrency,
    services,
    onError: (err) => errors.push(err),
    onFailed: (job, err) => errors.push(err),
  });
}

describe('createNodeWorker with real Redis', () => {
  it('two Workers with concurrency 1 run the two parallel branches at the same time', async () => {
    const name = uniqueQueueName('test-two-workers');
    const errors = [];
    const services = { sleep: createBarrier(2) };
    const queueA = createQueue({ ...REDIS_TEST, name, onError: (err) => errors.push(err) });
    const queueB = createQueue({ ...REDIS_TEST, name, onError: (err) => errors.push(err) });
    const deadLetters = deadLettersFor(name, (err) => errors.push(err));
    const workerA = testWorker(queueA, deadLetters, { concurrency: 1, services, errors });
    const workerB = testWorker(queueB, deadLetters, { concurrency: 1, services, errors });
    const seen = { A: [], B: [] };
    workerA.on('active', (job) => seen.A.push(job.data.nodeId));
    workerB.on('active', (job) => seen.B.push(job.data.nodeId));

    try {
      await Promise.all([workerA.waitUntilReady(), workerB.waitUntilReady()]);
      const runId = await startTestRun(parallelDelays, queueA);

      const run = await waitForRun(runId, { timeoutMs: BARRIER_TIMEOUT_MS + 1000 });

      expect(run.status).toBe('success');
      const states = await NodeRun.find({ runId }).select({ _id: 0, nodeId: 1, state: 1 }).lean();
      expect(states.every((node) => node.state === 'success')).toBe(true);
      const delaysOf = (ids) => ids.filter((id) => id === 'slowA' || id === 'slowB');
      expect(delaysOf(seen.A)).toHaveLength(1);
      expect(delaysOf(seen.B)).toHaveLength(1);
      expect([...delaysOf(seen.A), ...delaysOf(seen.B)].sort()).toEqual(['slowA', 'slowB']);
      expect(errors).toEqual([]);
    } finally {
      await workerA.close();
      await workerB.close();
      await queueB.close();
      await removeQueue(queueA);
      await removeQueue(deadLetters);
    }
  }, 10_000);

  it('close() waits for the job in progress, which then finishes the node and the run', async () => {
    const name = uniqueQueueName('test-close-waits');
    const errors = [];
    const started = signal();
    const release = signal();
    const services = {
      sleep: async () => {
        started.fire();
        await release.fired;
      },
    };
    const queue = createQueue({ ...REDIS_TEST, name, onError: (err) => errors.push(err) });
    const deadLetters = deadLettersFor(name, (err) => errors.push(err));
    const worker = testWorker(queue, deadLetters, { concurrency: 1, services, errors });

    try {
      await worker.waitUntilReady();
      const runId = await startTestRun(singleDelay, queue);
      await withTimeout(started.fired, WAIT_TIMEOUT_MS, 'the hold node starting');

      let closed = false;
      const closing = worker.close().then(() => {
        closed = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(closed).toBe(false);
      expect(await NodeRun.findOne({ runId, nodeId: 'hold' }).lean()).toMatchObject({ state: 'running' });

      release.fire();
      await withTimeout(closing, WAIT_TIMEOUT_MS, 'close()');

      expect(closed).toBe(true);
      expect(await NodeRun.findOne({ runId, nodeId: 'hold' }).lean()).toMatchObject({ state: 'success' });
      expect((await waitForRun(runId, { timeoutMs: 0 })).status).toBe('success');
      expect(errors).toEqual([]);
    } finally {
      release.fire();
      await worker.close();
      await removeQueue(queue);
      await removeQueue(deadLetters);
    }
  }, 10_000);

  it('retries a failing node with backoff: Flaky with failTimes 1 and retries 1 succeeds on attempt 2', async () => {
    const name = uniqueQueueName('test-retry');
    const errors = [];
    const queue = createQueue({ ...REDIS_TEST, name, onError: (err) => errors.push(err) });
    const deadLetters = deadLettersFor(name, (err) => errors.push(err));
    const worker = testWorker(queue, deadLetters, { concurrency: 1, services: {}, errors });

    try {
      await worker.waitUntilReady();
      const runId = await startTestRun(oneRetry, queue);

      const run = await waitForRun(runId, { timeoutMs: WAIT_TIMEOUT_MS });

      expect(run.status).toBe('success');
      expect(await NodeRun.findOne({ runId, nodeId: 'flaky' }).lean()).toMatchObject({
        state: 'success',
        attempts: 2,
        error: null,
        lastError: { name: 'Error', message: 'Flaky: planned failure (attempt 1 of 1)' },
      });
      expect(errors.map((err) => err.message)).toEqual(['Flaky: planned failure (attempt 1 of 1)']);
      expect(await deadLetters.getJobCounts()).toMatchObject({ waiting: 0 });
    } finally {
      await worker.close();
      await removeQueue(queue);
      await removeQueue(deadLetters);
    }
  }, 10_000);

  it('a final node failure lands in <name>-dlq as one waiting entry, and its own job completes', async () => {
    const name = uniqueQueueName('test-dlq');
    const errors = [];
    const queue = createQueue({ ...REDIS_TEST, name, onError: (err) => errors.push(err) });
    const deadLetters = deadLettersFor(name, (err) => errors.push(err));
    const worker = testWorker(queue, deadLetters, { concurrency: 1, services: {}, errors });

    try {
      await worker.waitUntilReady();
      const runId = await startTestRun(alwaysFails, queue);

      const run = await waitForRun(runId, { timeoutMs: WAIT_TIMEOUT_MS });

      expect(run.status).toBe('failed');
      expect(deadLetters.name).toBe(`${name}-dlq`);
      const entries = await deadLetters.getJobs(['waiting']);
      expect(entries).toHaveLength(1);
      const flaky = await NodeRun.findOne({ runId, nodeId: 'flaky' }).lean();
      expect(entries[0].id).toBe(jobIdFor(runId, 'flaky'));
      expect(entries[0].data).toEqual({
        runId: String(runId),
        nodeId: 'flaky',
        nodeType: 'flaky',
        error: { name: 'Error', message: 'Flaky: planned failure (attempt 1 of 99)' },
        attempts: 1,
        failedAt: flaky.finishedAt.toISOString(),
      });
      const ownJob = await queue.getJob(jobIdFor(runId, 'flaky'));
      expect(await ownJob.getState()).toBe('completed');
      expect(errors).toEqual([]);
    } finally {
      await worker.close();
      await removeQueue(queue);
      await removeQueue(deadLetters);
    }
  }, 10_000);

  it('a waiting Delay node is a delayed job in Redis, pending with queuedAt set, and no worker holds it', async () => {
    const name = uniqueQueueName('test-delay-waits');
    const errors = [];
    const startDone = signal();
    const queue = createQueue({ ...REDIS_TEST, name, onError: (err) => errors.push(err) });
    const deadLetters = deadLettersFor(name, (err) => errors.push(err));
    const worker = testWorker(queue, deadLetters, { concurrency: 1, errors });
    worker.on('completed', (job) => {
      if (job.data.nodeId === 'start') startDone.fire();
    });

    try {
      await worker.waitUntilReady();
      const runId = await startTestRun(delayed(60_000), queue);
      await withTimeout(startDone.fired, WAIT_TIMEOUT_MS, 'the start node finishing');

      const job = await queue.getJob(jobIdFor(runId, 'wait'));
      expect(await job.getState()).toBe('delayed');
      expect(job.opts.delay).toBe(60_000);
      expect(await queue.getActiveCount()).toBe(0);
      const waiting = await NodeRun.findOne({ runId, nodeId: 'wait' }).lean();
      expect(waiting.state).toBe('pending');
      expect(waiting.queuedAt).toBeInstanceOf(Date);
      expect(waiting.startedAt).toBeNull();

      await job.promote();
      const run = await waitForRun(runId, { timeoutMs: WAIT_TIMEOUT_MS });

      expect(run.status).toBe('success');
      expect(await NodeRun.findOne({ runId, nodeId: 'wait' }).lean()).toMatchObject({ state: 'success', attempts: 1 });
      expect(errors).toEqual([]);
    } finally {
      await worker.close();
      await removeQueue(queue);
      await removeQueue(deadLetters);
    }
  }, 10_000);

  it('a Delay node starts no earlier than ms after it was queued', async () => {
    const name = uniqueQueueName('test-delay-runs');
    const errors = [];
    const queue = createQueue({ ...REDIS_TEST, name, onError: (err) => errors.push(err) });
    const deadLetters = deadLettersFor(name, (err) => errors.push(err));
    const worker = testWorker(queue, deadLetters, { concurrency: 1, errors });

    try {
      await worker.waitUntilReady();
      const runId = await startTestRun(delayed(300), queue);

      const run = await waitForRun(runId, { timeoutMs: WAIT_TIMEOUT_MS });

      expect(run.status).toBe('success');
      const wait = await NodeRun.findOne({ runId, nodeId: 'wait' }).lean();
      expect(wait.state).toBe('success');
      expect(wait.startedAt.getTime() - wait.queuedAt.getTime()).toBeGreaterThanOrEqual(300);
      expect(errors).toEqual([]);
    } finally {
      await worker.close();
      await removeQueue(queue);
      await removeQueue(deadLetters);
    }
  }, 10_000);
});

describe('the default failed-job log line', () => {
  async function withLoggingWorker(prefix, body) {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const name = uniqueQueueName(prefix);
    const queue = createQueue({ ...REDIS_TEST, name, onError: vi.fn() });
    const deadLetters = deadLettersFor(name, vi.fn());
    const worker = createNodeWorker({ queue, deadLetters, ...REDIS_TEST, concurrency: 1 });
    try {
      await worker.waitUntilReady();
      await body({ queue, log });
    } finally {
      await worker.close();
      await removeQueue(queue);
      await removeQueue(deadLetters);
    }
  }

  it('is one "failed, final" line for a job with one attempt, with the password hidden', async () => {
    await withLoggingWorker('test-failed-log', async ({ queue, log }) => {
      const job = await queue.add(JOB_NAME, { runId: 'mongodb://alice:s3cret@x', nodeId: 'start' });

      await vi.waitFor(() => expect(log).toHaveBeenCalled(), { timeout: WAIT_TIMEOUT_MS });

      expect(log).toHaveBeenCalledTimes(1);
      const [line] = log.mock.calls[0];
      expect(line).toMatch(new RegExp(`^job ${job.id} failed, final: CastError: .*mongodb://\\*\\*\\*@x`));
      expect(line).not.toContain('s3cret');
      expect(line).not.toContain('\n');
    });
  });

  it('says "retrying" while attempts are left, then "failed, final" on the last one', async () => {
    await withLoggingWorker('test-retry-log', async ({ queue, log }) => {
      const job = await queue.add(JOB_NAME, { runId: 'not-an-id', nodeId: 'start' }, { attempts: 2 });

      await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(2), { timeout: WAIT_TIMEOUT_MS });

      const [first, second] = log.mock.calls.map(([line]) => line);
      expect(first).toMatch(new RegExp(`^job ${job.id}: attempt 1 of 2 failed, retrying: CastError: `));
      expect(second).toMatch(new RegExp(`^job ${job.id} failed, final: CastError: `));
    });
  });

  it('says "failed, final" for an UnrecoverableError even with attempts left, and BullMQ does not retry it', async () => {
    await withLoggingWorker('test-unrecoverable-log', async ({ queue, log }) => {
      const runId = String(new mongoose.Types.ObjectId());
      const job = await queue.add(JOB_NAME, { runId, nodeId: 'start' }, { attempts: 4 });

      await vi.waitFor(() => expect(log).toHaveBeenCalled(), { timeout: WAIT_TIMEOUT_MS });

      expect(log.mock.calls).toEqual([[`job ${job.id} failed, final: UnrecoverableError: run ${runId} not found`]]);
      const stored = await queue.getJob(job.id);
      expect(await stored.getState()).toBe('failed');
      expect(stored.attemptsMade).toBe(1);
    });
  });
});

describe('createConsoleLogger', () => {
  function fakeOut() {
    return { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  }

  it('adds the last 4 characters of the run id to node messages', () => {
    const out = fakeOut();
    createConsoleLogger(out).info('node fetch: success', { runId: '6750c1d2e3f4a5b6c7d8a1b2', nodeId: 'fetch' });
    expect(out.log).toHaveBeenCalledWith('node fetch: success (run …a1b2)');
  });

  it('leaves a message alone when it already contains the full run id, or has no run id', () => {
    const out = fakeOut();
    const logger = createConsoleLogger(out);
    logger.info('run 6750c1d2e3f4a5b6c7d8a1b2: success', { runId: '6750c1d2e3f4a5b6c7d8a1b2' });
    logger.info('hello');
    expect(out.log.mock.calls).toEqual([['run 6750c1d2e3f4a5b6c7d8a1b2: success'], ['hello']]);
  });

  it('sends warn to console.warn and error to console.error', () => {
    const out = fakeOut();
    const logger = createConsoleLogger(out);
    logger.warn('careful', { runId: 'abcd1234' });
    logger.error('broken', { runId: 'abcd1234' });
    expect(out.warn).toHaveBeenCalledWith('careful (run …1234)');
    expect(out.error).toHaveBeenCalledWith('broken (run …1234)');
  });
});
