import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import mongoose from 'mongoose';
import { NodeRun } from '../server/models/nodeRun.js';
import {
  QUEUE_NAME,
  JOB_NAME,
  DLQ_NAME,
  DLQ_JOB_NAME,
  deadLetterQueueName,
  addDeadLetter,
  jobOptions,
  BACKOFF,
  jobOptionsFor,
  createQueue,
  jobIdFor,
  addNodeJob,
  claimAndEnqueue,
  claimSkip,
  checkRedis,
  RedisConnectError,
} from '../server/queue.js';
import { useMemoryMongo } from './helpers/memoryMongo.js';
import { useRedis, REDIS_TEST, uniqueQueueName, removeQueue } from './helpers/redis.js';

useMemoryMongo();
const redis = useRedis();

let queue = null;

beforeAll(() => {
  if (!redis.client) return;
  queue = createQueue({ ...REDIS_TEST, name: uniqueQueueName('test-queue'), onError: vi.fn() });
});

afterAll(async () => {
  if (queue) await removeQueue(queue);
});

const newId = () => new mongoose.Types.ObjectId();
const node = (id, config) => ({ id, type: 'transform', ...(config && { config }) });
const delayNode = (id, ms) => ({ id, type: 'delay', config: { ms } });

function seed(runId, nodeId, fields = {}) {
  return NodeRun.create({ runId, nodeId, state: 'pending', ...fields });
}

async function jobsOf(runId) {
  const jobs = await queue.getJobs(['waiting']);
  return jobs.filter((job) => job.data.runId === String(runId));
}

function findNode(runId, nodeId) {
  return NodeRun.findOne({ runId, nodeId }).lean();
}

describe('queue constants', () => {
  it('jobIdFor joins runId and nodeId with "-" and never contains ":"', () => {
    const runId = newId();
    expect(jobIdFor(runId, 'fetchA')).toBe(`${runId.toHexString()}-fetchA`);
    expect(jobIdFor(String(runId), 'fetchA')).toBe(jobIdFor(runId, 'fetchA'));
    expect(jobIdFor(runId, 'fetchA')).not.toContain(':');
  });

  it('has one queue, one job name and the agreed job options', () => {
    expect(QUEUE_NAME).toBe('node-runs');
    expect(JOB_NAME).toBe('run-node');
    expect(jobOptions).toEqual({ removeOnComplete: { count: 1000 }, removeOnFail: { count: 5000 } });
    expect(Object.isFrozen(jobOptions)).toBe(true);
    expect(BACKOFF).toEqual({ type: 'exponential', delay: 1000, jitter: 0.5 });
    expect(Object.isFrozen(BACKOFF)).toBe(true);
  });

  it('names the dead-letter queue after the main queue', () => {
    expect(DLQ_NAME).toBe('node-runs-dlq');
    expect(deadLetterQueueName('test-abc')).toBe('test-abc-dlq');
    expect(DLQ_JOB_NAME).toBe('dead-node');
  });
});

describe('addDeadLetter', () => {
  it('stores one waiting entry with plain JSON data and ignores a second add for the same node', async () => {
    const deadLetters = createQueue({ ...REDIS_TEST, name: uniqueQueueName('test-dlq'), onError: vi.fn() });
    const runId = newId();
    const failedAt = new Date('2026-12-09T10:15:02.123Z');
    const entry = {
      runId,
      nodeId: 'flaky',
      nodeType: 'flaky',
      error: { name: 'Error', message: 'boom' },
      attempts: 4,
      failedAt,
    };
    try {
      const first = await addDeadLetter(deadLetters, entry);
      const second = await addDeadLetter(deadLetters, { ...entry, attempts: 99 });

      expect(second.id).toBe(first.id);
      const jobs = await deadLetters.getJobs(['waiting']);
      expect(jobs).toHaveLength(1);
      expect(jobs[0].id).toBe(jobIdFor(runId, 'flaky'));
      expect(jobs[0].name).toBe(DLQ_JOB_NAME);
      expect(jobs[0].data).toEqual({
        runId: runId.toHexString(),
        nodeId: 'flaky',
        nodeType: 'flaky',
        error: { name: 'Error', message: 'boom' },
        attempts: 4,
        failedAt: '2026-12-09T10:15:02.123Z',
      });
    } finally {
      await removeQueue(deadLetters);
    }
  });
});

describe('jobOptionsFor', () => {
  it('gives the remove options, the backoff, and attempts = retries + 1 (default 3 retries)', () => {
    expect(jobOptionsFor(node('A'))).toEqual({
      removeOnComplete: { count: 1000 },
      removeOnFail: { count: 5000 },
      attempts: 4,
      backoff: { type: 'exponential', delay: 1000, jitter: 0.5 },
    });
    expect(jobOptionsFor(node('A', { retries: 0 })).attempts).toBe(1);
    expect(jobOptionsFor(node('A', { retries: 10 })).attempts).toBe(11);
  });

  it('returns a new backoff object each time, so BACKOFF itself is never shared', () => {
    const opts = jobOptionsFor(node('A'));
    expect(opts.backoff).not.toBe(BACKOFF);
    expect(Object.isFrozen(opts.backoff)).toBe(false);
  });

  it("gives a Delay node its ms as the job's delay", () => {
    expect(jobOptionsFor(delayNode('D', 2000))).toEqual({
      removeOnComplete: { count: 1000 },
      removeOnFail: { count: 5000 },
      attempts: 4,
      backoff: { type: 'exponential', delay: 1000, jitter: 0.5 },
      delay: 2000,
    });
  });

  it('gives no delay to a Delay node with ms 0, or to any other node', () => {
    expect(jobOptionsFor(delayNode('D', 0))).not.toHaveProperty('delay');
    expect(jobOptionsFor(node('A', { ms: 2000 }))).not.toHaveProperty('delay');
  });
});

describe('createQueue', () => {
  it('turns off the offline queue only when failFast is true', async () => {
    const fast = createQueue({ ...REDIS_TEST, name: uniqueQueueName('test-fast'), failFast: true, onError: vi.fn() });
    const normal = createQueue({ ...REDIS_TEST, name: uniqueQueueName('test-normal'), onError: vi.fn() });
    try {
      expect(fast.opts.connection.enableOfflineQueue).toBe(false);
      expect(normal.opts.connection).not.toHaveProperty('enableOfflineQueue');
    } finally {
      await fast.close();
      await normal.close();
    }
  });

  it('always attaches an error listener: the given one, or a console.error line', async () => {
    const onError = vi.fn();
    const custom = createQueue({ ...REDIS_TEST, name: uniqueQueueName('test-custom'), onError });
    const plain = createQueue({ ...REDIS_TEST, name: uniqueQueueName('test-plain') });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      custom.emit('error', new Error('lost connection'));
      plain.emit('error', new Error('lost connection'));
      expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'lost connection' }));
      expect(log).toHaveBeenCalledWith('Redis queue error: lost connection');
    } finally {
      log.mockRestore();
      await custom.close();
      await plain.close();
    }
  });
});

describe('checkRedis', () => {
  const TIMEOUT_MS = 1234;

  function spyTimers() {
    const set = vi.spyOn(globalThis, 'setTimeout');
    const clear = vi.spyOn(globalThis, 'clearTimeout');
    const handle = () => {
      const index = set.mock.calls.findIndex(([, ms]) => ms === TIMEOUT_MS);
      return index === -1 ? undefined : set.mock.results[index].value;
    };
    return { clear, handle };
  }

  it('passes against Memurai, then clears its timer and removes its error listener', async () => {
    const checked = createQueue({ ...REDIS_TEST, name: uniqueQueueName('test-check'), onError: vi.fn() });
    const listenersBefore = checked.listenerCount('error');
    const timers = spyTimers();
    try {
      await expect(checkRedis(checked, { ...REDIS_TEST, timeoutMs: TIMEOUT_MS })).resolves.toBeUndefined();
      expect(timers.handle()).toBeDefined();
      expect(timers.clear).toHaveBeenCalledWith(timers.handle());
      expect(checked.listenerCount('error')).toBe(listenersBefore);
    } finally {
      vi.restoreAllMocks();
      await checked.close();
    }
  });

  it('fails within its timeout on an unused port, with the reason and the Memurai hint, and also cleans up', async () => {
    const port = 6390;
    const unreachable = createQueue({ host: REDIS_TEST.host, port, name: uniqueQueueName('test-down'), onError: vi.fn() });
    const listenersBefore = unreachable.listenerCount('error');
    const timers = spyTimers();
    const started = Date.now();
    try {
      const err = await checkRedis(unreachable, { host: REDIS_TEST.host, port, timeoutMs: TIMEOUT_MS }).catch((e) => e);
      expect(err).toBeInstanceOf(RedisConnectError);
      expect(err.message).toMatch(
        /^could not connect to Redis at 127\.0\.0\.1:6390 \(.*ECONNREFUSED.*\)\. Is Memurai running\? net start memurai$/,
      );
      expect(Date.now() - started).toBeLessThan(TIMEOUT_MS + 500);
      expect(timers.clear).toHaveBeenCalledWith(timers.handle());
      expect(unreachable.listenerCount('error')).toBe(listenersBefore);
    } finally {
      vi.restoreAllMocks();
      await unreachable.close();
    }
  });
});

describe('claimAndEnqueue', () => {
  it('wins on a pending, unclaimed node: sets queuedAt and adds exactly one job', async () => {
    const runId = newId();
    await seed(runId, 'A');

    expect(await claimAndEnqueue(queue, runId, node('A'))).toBe(true);

    const doc = await findNode(runId, 'A');
    expect(doc.state).toBe('pending');
    expect(doc.queuedAt).toBeInstanceOf(Date);

    const jobs = await jobsOf(runId);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].id).toBe(jobIdFor(runId, 'A'));
    expect(jobs[0].name).toBe(JOB_NAME);
    expect(jobs[0].data).toEqual({ runId: String(runId), nodeId: 'A' });
    expect(jobs[0].opts).toMatchObject({
      attempts: 4,
      backoff: { type: 'exponential', delay: 1000, jitter: 0.5 },
      removeOnComplete: { count: 1000 },
      removeOnFail: { count: 5000 },
    });
  });

  it('loses a second time: returns false, keeps queuedAt and adds no job', async () => {
    const runId = newId();
    await seed(runId, 'A');
    await claimAndEnqueue(queue, runId, node('A'));
    const firstQueuedAt = (await findNode(runId, 'A')).queuedAt;

    expect(await claimAndEnqueue(queue, runId, node('A'))).toBe(false);
    expect((await findNode(runId, 'A')).queuedAt).toEqual(firstQueuedAt);
    expect(await jobsOf(runId)).toHaveLength(1);
  });

  it('10 claims at the same time: exactly one wins and exactly one job is added', async () => {
    const runId = newId();
    await seed(runId, 'merge');

    const results = await Promise.all(Array.from({ length: 10 }, () => claimAndEnqueue(queue, runId, node('merge'))));

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await jobsOf(runId)).toHaveLength(1);
  });

  it.each(['running', 'success', 'failed', 'skipped'])('loses on a node that is %s', async (state) => {
    const runId = newId();
    await seed(runId, 'A', { state });

    expect(await claimAndEnqueue(queue, runId, node('A'))).toBe(false);
    expect(await jobsOf(runId)).toHaveLength(0);
  });

  it('loses on a NodeRun that does not exist and creates no document (no upsert)', async () => {
    const runId = newId();

    expect(await claimAndEnqueue(queue, runId, node('ghost'))).toBe(false);
    expect(await NodeRun.countDocuments({ runId })).toBe(0);
    expect(await jobsOf(runId)).toHaveLength(0);
  });

  it('claiming node X in run 1 does not touch node X in run 2', async () => {
    const run1 = newId();
    const run2 = newId();
    await seed(run1, 'X');
    await seed(run2, 'X');

    expect(await claimAndEnqueue(queue, run1, node('X'))).toBe(true);
    expect(await findNode(run2, 'X')).toMatchObject({ state: 'pending', queuedAt: null });

    expect(await claimAndEnqueue(queue, run2, node('X'))).toBe(true);
    expect((await jobsOf(run1)).map((job) => job.id)).toEqual([jobIdFor(run1, 'X')]);
    expect((await jobsOf(run2)).map((job) => job.id)).toEqual([jobIdFor(run2, 'X')]);
  });

  it('when add fails, the error is passed on and the node stays claimed', async () => {
    const runId = newId();
    await seed(runId, 'A');
    const brokenQueue = { add: vi.fn().mockRejectedValue(new Error('Redis is down')) };

    await expect(claimAndEnqueue(brokenQueue, runId, node('A'))).rejects.toThrow('Redis is down');

    expect(await findNode(runId, 'A')).toMatchObject({ state: 'pending', queuedAt: expect.any(Date) });
    expect(await claimAndEnqueue(queue, runId, node('A'))).toBe(false);
    expect(await jobsOf(runId)).toHaveLength(0);
  });
});

describe('claimSkip', () => {
  it('wins on a pending, unclaimed node: sets skipped and finishedAt, adds no job', async () => {
    const runId = newId();
    await seed(runId, 'cold');

    expect(await claimSkip(runId, 'cold')).toBe(true);

    expect(await findNode(runId, 'cold')).toMatchObject({
      state: 'skipped',
      finishedAt: expect.any(Date),
      queuedAt: null,
    });
    expect(await jobsOf(runId)).toHaveLength(0);
  });

  it('a skip after a start loses, and the node stays claimed and pending', async () => {
    const runId = newId();
    await seed(runId, 'A');
    await claimAndEnqueue(queue, runId, node('A'));

    expect(await claimSkip(runId, 'A')).toBe(false);
    expect(await findNode(runId, 'A')).toMatchObject({ state: 'pending', queuedAt: expect.any(Date) });
  });

  it('a start after a skip loses and adds no job', async () => {
    const runId = newId();
    await seed(runId, 'A');
    await claimSkip(runId, 'A');

    expect(await claimAndEnqueue(queue, runId, node('A'))).toBe(false);
    expect(await jobsOf(runId)).toHaveLength(0);
  });

  it('a skip and a start at the same time: exactly one wins', async () => {
    const runId = newId();
    await seed(runId, 'A');

    const [started, skipped] = await Promise.all([claimAndEnqueue(queue, runId, node('A')), claimSkip(runId, 'A')]);

    expect(started).not.toBe(skipped);
    const doc = await findNode(runId, 'A');
    const jobs = await jobsOf(runId);
    if (started) {
      expect(doc).toMatchObject({ state: 'pending', queuedAt: expect.any(Date) });
      expect(jobs).toHaveLength(1);
    } else {
      expect(doc).toMatchObject({ state: 'skipped', queuedAt: null });
      expect(jobs).toHaveLength(0);
    }
  });

  it('loses on a NodeRun that does not exist and creates no document (no upsert)', async () => {
    const runId = newId();

    expect(await claimSkip(runId, 'ghost')).toBe(false);
    expect(await NodeRun.countDocuments({ runId })).toBe(0);
  });
});

describe('addNodeJob', () => {
  it('stores runId as a plain string and ignores a second add with the same jobId', async () => {
    const runId = newId();

    const first = await addNodeJob(queue, runId, node('A'));
    const second = await addNodeJob(queue, runId, node('A'));

    expect(second.id).toBe(first.id);
    const jobs = await jobsOf(runId);
    expect(jobs).toHaveLength(1);
    expect(typeof jobs[0].data.runId).toBe('string');
    expect(jobs[0].data.runId).toBe(runId.toHexString());
  });

  it("stores the node's own attempts and the backoff in Redis", async () => {
    const runId = newId();

    await addNodeJob(queue, runId, node('B', { retries: 2 }));
    await addNodeJob(queue, runId, node('C', { retries: 0 }));

    const byNode = Object.fromEntries((await jobsOf(runId)).map((job) => [job.data.nodeId, job.opts]));
    expect(byNode.B).toMatchObject({ attempts: 3, backoff: { type: 'exponential', delay: 1000, jitter: 0.5 } });
    expect(byNode.C).toMatchObject({ attempts: 1 });
  });

  it('adds a Delay node as a delayed job and ignores a second add while it waits', async () => {
    const runId = newId();

    const first = await addNodeJob(queue, runId, delayNode('W', 60_000));
    const second = await addNodeJob(queue, runId, delayNode('W', 60_000));

    expect(second.id).toBe(first.id);
    const delayed = (await queue.getJobs(['delayed'])).filter((job) => job.data.runId === String(runId));
    expect(delayed).toHaveLength(1);
    expect(delayed[0].opts.delay).toBe(60_000);
    expect(await queue.getJobState(first.id)).toBe('delayed');
    expect(await jobsOf(runId)).toEqual([]);
  });
});

describe('claim log lines', () => {
  it('a won start claim writes one "queued" line, at the same time as queuedAt', async () => {
    const runId = newId();
    await seed(runId, 'A');

    await claimAndEnqueue(queue, runId, node('A'));

    const doc = await findNode(runId, 'A');
    expect(doc.logCount).toBe(1);
    expect(doc.logs).toEqual([{ at: doc.queuedAt, level: 'info', message: 'queued' }]);
  });

  it('a Delay node with ms > 0 says how long it waits; with ms 0 it is just "queued"', async () => {
    const runId = newId();
    await seed(runId, 'wait');
    await seed(runId, 'now');

    await claimAndEnqueue(queue, runId, delayNode('wait', 60_000));
    await claimAndEnqueue(queue, runId, delayNode('now', 0));

    expect((await findNode(runId, 'wait')).logs.map((line) => line.message)).toEqual(['queued, waits 60000 ms']);
    expect((await findNode(runId, 'now')).logs.map((line) => line.message)).toEqual(['queued']);
  });

  it('a lost start claim writes no line', async () => {
    const runId = newId();
    await seed(runId, 'A');
    await seed(runId, 'busy', { state: 'running' });
    await claimAndEnqueue(queue, runId, node('A'));

    expect(await claimAndEnqueue(queue, runId, node('A'))).toBe(false);
    expect(await claimAndEnqueue(queue, runId, node('busy'))).toBe(false);

    expect(await findNode(runId, 'A')).toMatchObject({ logCount: 1 });
    expect(await findNode(runId, 'busy')).toMatchObject({ logs: [], logCount: 0 });
  });

  it('10 claims at the same time write exactly one line', async () => {
    const runId = newId();
    await seed(runId, 'merge');

    await Promise.all(Array.from({ length: 10 }, () => claimAndEnqueue(queue, runId, node('merge'))));

    const doc = await findNode(runId, 'merge');
    expect(doc.logCount).toBe(1);
    expect(doc.logs.map((line) => line.message)).toEqual(['queued']);
  });

  it('a won skip claim writes one "skipped" line, at the same time as finishedAt', async () => {
    const runId = newId();
    await seed(runId, 'cold');

    await claimSkip(runId, 'cold');

    const doc = await findNode(runId, 'cold');
    expect(doc.logCount).toBe(1);
    expect(doc.logs).toEqual([{ at: doc.finishedAt, level: 'info', message: 'skipped' }]);
  });

  it('a lost skip claim writes no line', async () => {
    const runId = newId();
    await seed(runId, 'A');
    await claimAndEnqueue(queue, runId, node('A'));

    expect(await claimSkip(runId, 'A')).toBe(false);

    const doc = await findNode(runId, 'A');
    expect(doc.logCount).toBe(1);
    expect(doc.logs.map((line) => line.message)).toEqual(['queued']);
  });
});
