import { describe, it, expect } from 'vitest';
import { Run } from '../server/models/run.js';
import { NodeRun } from '../server/models/nodeRun.js';
import { createQueue, deadLetterQueueName, jobIdFor } from '../server/queue.js';
import { createWorkflow } from '../server/services/workflowService.js';
import { startRun } from '../server/services/runService.js';
import { executors } from '../shared/executors/index.js';
import { createNodeWorker } from '../worker/nodeWorker.js';
import { createRecovery, MAX_RECOVERIES, NEVER_STARTED_AFTER_MS } from '../worker/recovery.js';
import { useMemoryMongo } from './helpers/memoryMongo.js';
import { useRedis, REDIS_TEST, uniqueQueueName, removeQueue } from './helpers/redis.js';
import { waitForRun } from './helpers/runs.js';

useMemoryMongo();
useRedis();

const POLL_MS = 20;
const JOB_WAIT_MS = 3000;
const WORKER_TEST_MS = 10_000;

const twoStep = {
  nodes: [
    { id: 'start', type: 'manual' },
    { id: 'step', type: 'transform', config: { set: { done: true } } },
  ],
  edges: [{ source: 'start', target: 'step' }],
};

const flakyChain = {
  nodes: [
    { id: 'start', type: 'manual' },
    { id: 'flaky', type: 'flaky', config: { failTimes: 99, retries: 0 } },
    { id: 'after', type: 'transform', config: { set: { done: true } } },
  ],
  edges: [
    { source: 'start', target: 'flaky' },
    { source: 'flaky', target: 'after' },
  ],
};

const boomChain = {
  nodes: [
    { id: 'start', type: 'manual' },
    { id: 'boom', type: 'transform', config: { set: { x: 1 } } },
    { id: 'after', type: 'transform', config: { set: { done: true } } },
  ],
  edges: [
    { source: 'start', target: 'boom' },
    { source: 'boom', target: 'after' },
  ],
};

const delayChain = {
  nodes: [
    { id: 'start', type: 'manual' },
    { id: 'wait', type: 'delay', config: { ms: 60_000 } },
  ],
  edges: [{ source: 'start', target: 'wait' }],
};

const unrecoverableLooking = {
  ...executors,
  transform: {
    ...executors.transform,
    execute() {
      const err = new Error('looks unrecoverable');
      err.name = 'UnrecoverableError';
      throw err;
    },
  },
};

const idleQueue = { add: async () => ({}) };
const brokenDeadLetters = { name: 'broken-dlq', add: async () => Promise.reject(new Error('DLQ is down')) };

function failingOnce(deadLetters) {
  let failed = false;
  return {
    name: deadLetters.name,
    add(...args) {
      if (!failed) {
        failed = true;
        return Promise.reject(new Error('DLQ is down'));
      }
      return deadLetters.add(...args);
    },
  };
}

function captureLogger() {
  const lines = [];
  const logger = {
    info: (message) => lines.push(`info: ${message}`),
    warn: (message) => lines.push(`warn: ${message}`),
    error: (message) => lines.push(`error: ${message}`),
  };
  return { lines, logger };
}

async function withSetup(body) {
  const name = uniqueQueueName('test-recovery');
  const errors = [];
  const onError = (err) => errors.push(err);
  const queue = createQueue({ ...REDIS_TEST, name, onError });
  const deadLetters = createQueue({ ...REDIS_TEST, name: deadLetterQueueName(name), onError });
  const { lines, logger } = captureLogger();
  const recovery = createRecovery({ queue, deadLetters, logger });
  let worker = null;

  async function startWorker({ registry, workerDeadLetters = deadLetters } = {}) {
    worker = createNodeWorker({
      queue,
      deadLetters: workerDeadLetters,
      ...REDIS_TEST,
      concurrency: 1,
      registry,
      onError,
      onFailed: () => {},
    });
    await worker.waitUntilReady();
  }

  try {
    await body({ queue, deadLetters, recovery, logger, lines, errors, startWorker });
  } finally {
    if (worker) await worker.close();
    await removeQueue(queue);
    await removeQueue(deadLetters);
  }
}

async function startTestRun(workflow, queue) {
  const saved = await createWorkflow({ name: 'recovery test', ...workflow });
  const { run } = await startRun(String(saved._id), {}, { queue });
  return run._id;
}

async function waitForJobState(queue, jobId, wanted) {
  const deadline = Date.now() + JOB_WAIT_MS;
  for (;;) {
    const state = await queue.getJobState(jobId);
    if (state === wanted) return;
    if (Date.now() > deadline) {
      throw new Error(`waitForJobState: job ${jobId} is "${state}", not "${wanted}", after ${JOB_WAIT_MS} ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

function findNode(runId, nodeId) {
  return NodeRun.findOne({ runId, nodeId }).lean();
}

function makeOld(runId) {
  return Run.updateOne({ _id: runId }, { $set: { startedAt: new Date(Date.now() - NEVER_STARTED_AFTER_MS - 60_000) } });
}

const action = (runId, nodeId, name) => ({ runId: String(runId), nodeId, action: name });

describe('createRecovery', () => {
  it('needs a queue and a deadLetters queue', () => {
    expect(() => createRecovery({ deadLetters: idleQueue })).toThrow(TypeError);
    expect(() => createRecovery({ queue: idleQueue })).toThrow(TypeError);
  });

  it('gives up after 3 recoveries and calls a run old after 5 minutes', () => {
    expect(MAX_RECOVERIES).toBe(3);
    expect(NEVER_STARTED_AFTER_MS).toBe(300_000);
  });
});

describe('recoverOnce: jobs', () => {
  it('adds a missing job again for a claimed node, and a second pass does nothing', () =>
    withSetup(async ({ queue, recovery, lines }) => {
      const runId = await startTestRun(twoStep, queue);
      const jobId = jobIdFor(runId, 'start');
      await queue.remove(jobId);
      expect(await queue.getJobState(jobId)).toBe('unknown');

      expect(await recovery.recoverOnce()).toEqual([action(runId, 'start', 'job-added')]);
      expect(await queue.getJobState(jobId)).toBe('waiting');
      expect((await queue.getJob(jobId)).data).toEqual({ runId: String(runId), nodeId: 'start' });

      expect(await recovery.recoverOnce()).toEqual([]);
      expect((await findNode(runId, 'start')).recoveries).toBe(0);
      expect(lines).toEqual(['warn: recovery: node start: job added again (it was missing)']);
    }));

  it('leaves completed and delayed jobs alone, and a final node whose job is gone', () =>
    withSetup(async ({ queue, recovery, lines, errors, startWorker }) => {
      await startWorker();
      const runId = await startTestRun(delayChain, queue);
      const startJob = jobIdFor(runId, 'start');
      const waitJob = jobIdFor(runId, 'wait');
      await waitForJobState(queue, waitJob, 'delayed');
      await waitForJobState(queue, startJob, 'completed');

      expect(await recovery.recoverOnce()).toEqual([]);

      await queue.remove(startJob);
      expect(await queue.getJobState(startJob)).toBe('unknown');
      expect(await recovery.recoverOnce()).toEqual([]);

      expect(await queue.getJobState(waitJob)).toBe('delayed');
      expect(await queue.getJobState(startJob)).toBe('unknown');
      expect((await Run.findById(runId).lean()).status).toBe('running');
      expect(lines).toEqual([]);
      expect(errors).toEqual([]);
    }), WORKER_TEST_MS);

  it('open point (a): a failed node whose job failed after its save is retried, files its DLQ entry and decides its children', () =>
    withSetup(async ({ queue, deadLetters, recovery, errors, startWorker }) => {
      await startWorker({ workerDeadLetters: failingOnce(deadLetters) });
      const runId = await startTestRun(flakyChain, queue);
      const flakyJob = jobIdFor(runId, 'flaky');
      await waitForJobState(queue, flakyJob, 'failed');

      expect(await findNode(runId, 'flaky')).toMatchObject({ state: 'failed', attempts: 1, recoveries: 0 });
      expect(await findNode(runId, 'after')).toMatchObject({ state: 'pending', queuedAt: null });
      expect((await Run.findById(runId).lean()).status).toBe('running');
      expect(await deadLetters.getJobCounts()).toMatchObject({ waiting: 0 });

      expect(await recovery.recoverOnce()).toEqual([action(runId, 'flaky', 'job-retried')]);
      const run = await waitForRun(runId);

      expect(run).toMatchObject({ status: 'failed', error: null });
      expect(await findNode(runId, 'flaky')).toMatchObject({ state: 'failed', attempts: 1, recoveries: 1 });
      expect((await findNode(runId, 'after')).state).toBe('skipped');
      const entries = await deadLetters.getJobs(['waiting']);
      expect(entries.map((entry) => entry.data.nodeId)).toEqual(['flaky']);
      expect(errors).toEqual([]);
    }), WORKER_TEST_MS);

  it('two passes at the same time retry one failed job once', () =>
    withSetup(async ({ queue, deadLetters, recovery, errors, startWorker }) => {
      await startWorker({ workerDeadLetters: failingOnce(deadLetters) });
      const runId = await startTestRun(flakyChain, queue);
      await waitForJobState(queue, jobIdFor(runId, 'flaky'), 'failed');
      const other = createRecovery({ queue, deadLetters });

      const [first, second] = await Promise.all([recovery.recoverOnce(), other.recoverOnce()]);

      expect([...first, ...second]).toEqual([action(runId, 'flaky', 'job-retried')]);
      expect((await waitForRun(runId)).status).toBe('failed');
      expect((await findNode(runId, 'flaky')).recoveries).toBe(1);
      expect(await deadLetters.getJobCounts()).toMatchObject({ waiting: 1 });
      expect(errors).toEqual([]);
    }), WORKER_TEST_MS);
});

describe('recoverOnce: the limit', () => {
  it('retries 3 times, then the soft give-up saves the node failed and the DAG finishes by the normal rules', () =>
    withSetup(async ({ queue, deadLetters, recovery, lines, errors, startWorker }) => {
      await startWorker({ registry: unrecoverableLooking });
      const runId = await startTestRun(boomChain, queue);
      const boomJob = jobIdFor(runId, 'boom');

      for (let round = 1; round <= MAX_RECOVERIES; round += 1) {
        await waitForJobState(queue, boomJob, 'failed');
        expect(await findNode(runId, 'boom')).toMatchObject({ state: 'running', attempts: 1, recoveries: round - 1 });
        expect(await recovery.recoverOnce()).toEqual([action(runId, 'boom', 'job-retried')]);
      }
      await waitForJobState(queue, boomJob, 'failed');
      expect(await recovery.recoverOnce()).toEqual([action(runId, 'boom', 'node-given-up')]);
      const run = await waitForRun(runId);

      expect(run).toMatchObject({ status: 'failed', error: null });
      const gaveUp = { name: 'RecoveryError', message: 'gave up after 3 recoveries: looks unrecoverable' };
      const boom = await findNode(runId, 'boom');
      expect(boom).toMatchObject({ state: 'failed', error: gaveUp, lastError: gaveUp, attempts: 1, recoveries: 4 });
      expect(boom.finishedAt).toBeInstanceOf(Date);
      expect((await findNode(runId, 'after')).state).toBe('skipped');

      const entries = await deadLetters.getJobs(['waiting']);
      expect(entries).toHaveLength(1);
      expect(entries[0].data).toEqual({
        runId: String(runId),
        nodeId: 'boom',
        nodeType: 'transform',
        error: gaveUp,
        attempts: 1,
        failedAt: boom.finishedAt.toISOString(),
      });
      expect(lines).toEqual([
        'warn: recovery: node boom: failed job retried (recovery 1 of 3)',
        'warn: recovery: node boom: failed job retried (recovery 2 of 3)',
        'warn: recovery: node boom: failed job retried (recovery 3 of 3)',
        'warn: recovery: node boom: gave up after 3 recoveries, saved as failed',
      ]);
      expect(errors).toEqual([]);
    }), WORKER_TEST_MS);

  it.each([
    ['works', false],
    ['is broken too', true],
  ])('hard give-up when even the "already final" path keeps failing (recovery DLQ %s)', (_label, recoveryDlqBroken) =>
    withSetup(async ({ queue, deadLetters, logger, lines, errors, startWorker }) => {
      await startWorker({ workerDeadLetters: brokenDeadLetters });
      const recovery = createRecovery({ queue, deadLetters: recoveryDlqBroken ? brokenDeadLetters : deadLetters, logger });
      const runId = await startTestRun(flakyChain, queue);
      const flakyJob = jobIdFor(runId, 'flaky');

      for (let round = 1; round <= MAX_RECOVERIES; round += 1) {
        await waitForJobState(queue, flakyJob, 'failed');
        expect(await recovery.recoverOnce()).toEqual([action(runId, 'flaky', 'job-retried')]);
      }
      await waitForJobState(queue, flakyJob, 'failed');
      expect(await recovery.recoverOnce()).toEqual([action(runId, 'flaky', 'run-given-up')]);

      const run = await Run.findById(runId).lean();
      expect(run).toMatchObject({
        status: 'failed',
        error: { name: 'RecoveryError', message: 'node "flaky": gave up after 3 recoveries' },
      });
      expect(run.finishedAt).toBeInstanceOf(Date);
      expect(await findNode(runId, 'flaky')).toMatchObject({ state: 'failed', recoveries: 3 });
      expect((await findNode(runId, 'after')).state).toBe('pending');

      const entries = await deadLetters.getJobs(['waiting']);
      const failedLine = `error: recovery: run ${runId}: node "flaky": gave up after 3 recoveries, run failed`;
      if (recoveryDlqBroken) {
        expect(entries).toHaveLength(0);
        expect(lines.slice(-2)).toEqual([
          failedLine,
          'error: recovery: node flaky: could not add to the dead-letter queue: Error: DLQ is down',
        ]);
      } else {
        expect(entries.map((entry) => entry.data.nodeId)).toEqual(['flaky']);
        expect(lines.at(-1)).toBe(failedLine);
      }

      expect(await recovery.recoverOnce()).toEqual([]);
      expect(await queue.getJobState(flakyJob)).toBe('failed');
      expect(errors).toEqual([]);
    }), WORKER_TEST_MS);
});

describe('recoverOnce: runs', () => {
  it('backstop: all nodes final with no jobs files the DLQ entry and writes the run status once', () =>
    withSetup(async ({ deadLetters, recovery, lines }) => {
      const runId = await startTestRun(flakyChain, idleQueue);
      const finishedAt = new Date('2026-01-01T00:00:00Z');
      const error = { name: 'Error', message: 'boom' };
      await NodeRun.updateOne({ runId, nodeId: 'start' }, { $set: { state: 'success', finishedAt } });
      await NodeRun.updateOne(
        { runId, nodeId: 'flaky' },
        { $set: { state: 'failed', queuedAt: finishedAt, error, attempts: 1, finishedAt } },
      );
      await NodeRun.updateOne({ runId, nodeId: 'after' }, { $set: { state: 'skipped', finishedAt } });

      expect(await recovery.recoverOnce()).toEqual([action(runId, null, 'run-finished')]);

      const run = await Run.findById(runId).lean();
      expect(run).toMatchObject({ status: 'failed', error: null });
      const entries = await deadLetters.getJobs(['waiting']);
      expect(entries.map((entry) => entry.data)).toEqual([
        { runId: String(runId), nodeId: 'flaky', nodeType: 'flaky', error, attempts: 1, failedAt: finishedAt.toISOString() },
      ]);
      expect(lines).toEqual([`warn: recovery: run ${runId}: failed (all nodes were final)`]);

      expect(await recovery.recoverOnce()).toEqual([]);
      expect((await Run.findById(runId).lean()).finishedAt).toEqual(run.finishedAt);
    }));

  it('a run with no NodeRuns: left alone while young, failed as "run never started" when old, never success', () =>
    withSetup(async ({ recovery, lines }) => {
      const runId = await startTestRun(twoStep, idleQueue);
      await NodeRun.deleteMany({ runId });

      expect(await recovery.recoverOnce()).toEqual([]);
      expect((await Run.findById(runId).lean()).status).toBe('running');

      await makeOld(runId);
      expect(await recovery.recoverOnce()).toEqual([action(runId, null, 'run-never-started')]);
      expect(await Run.findById(runId).lean()).toMatchObject({
        status: 'failed',
        error: { name: 'RecoveryError', message: 'run never started' },
      });
      expect(lines).toEqual([`error: recovery: run ${runId}: never started, run failed`]);
      expect(await recovery.recoverOnce()).toEqual([]);
    }));

  it('a run with one NodeRun missing and the rest final is never marked success', () =>
    withSetup(async ({ recovery }) => {
      const runId = await startTestRun(twoStep, idleQueue);
      await NodeRun.updateOne({ runId, nodeId: 'start' }, { $set: { state: 'success', finishedAt: new Date() } });
      await NodeRun.deleteOne({ runId, nodeId: 'step' });

      expect(await recovery.recoverOnce()).toEqual([]);
      expect((await Run.findById(runId).lean()).status).toBe('running');

      await makeOld(runId);
      expect(await recovery.recoverOnce()).toEqual([action(runId, null, 'run-never-started')]);
      expect((await Run.findById(runId).lean()).status).toBe('failed');
    }));

  it('an unclaimed trigger: left alone while young, failed when old, and recovery never claims it', () =>
    withSetup(async ({ queue, recovery }) => {
      const runId = await startTestRun(twoStep, idleQueue);
      await NodeRun.updateOne({ runId, nodeId: 'start' }, { $set: { queuedAt: null } });
      const startJob = jobIdFor(runId, 'start');

      expect(await recovery.recoverOnce()).toEqual([]);
      expect((await Run.findById(runId).lean()).status).toBe('running');
      expect(await findNode(runId, 'start')).toMatchObject({ state: 'pending', queuedAt: null });
      expect(await queue.getJobState(startJob)).toBe('unknown');

      await makeOld(runId);
      expect(await recovery.recoverOnce()).toEqual([action(runId, null, 'run-never-started')]);
      expect(await Run.findById(runId).lean()).toMatchObject({
        status: 'failed',
        error: { name: 'RecoveryError', message: 'run never started' },
      });
      expect(await findNode(runId, 'start')).toMatchObject({ state: 'pending', queuedAt: null });
      expect(await queue.getJobState(startJob)).toBe('unknown');
    }));
});

describe('recoverOnce: log lines', () => {
  const messagesOf = (doc) => doc.logs.map((line) => line.message);
  const leakyRegistry = {
    ...executors,
    transform: {
      ...executors.transform,
      execute() {
        const err = new Error('connect to mongodb://user:secret@db failed');
        err.name = 'UnrecoverableError';
        throw err;
      },
    },
  };

  it('a job added again writes one warn line on its node, and a second pass writes none', () =>
    withSetup(async ({ queue, recovery }) => {
      const runId = await startTestRun(twoStep, queue);
      await queue.remove(jobIdFor(runId, 'start'));

      await recovery.recoverOnce();
      await recovery.recoverOnce();

      const start = await findNode(runId, 'start');
      expect(messagesOf(start)).toEqual(['queued', 'recovery: job added again (it was missing)']);
      expect(start.logs[1].level).toBe('warn');
      expect(start.logCount).toBe(2);
    }));

  it('(d) the "job added again" line is not written once the node is final', () =>
    withSetup(async ({ queue, recovery }) => {
      const runId = await startTestRun(twoStep, queue);
      await queue.remove(jobIdFor(runId, 'start'));
      const realAdd = queue.add.bind(queue);
      queue.add = async (...args) => {
        const job = await realAdd(...args);
        await NodeRun.updateOne({ runId, nodeId: 'start' }, { $set: { state: 'success', finishedAt: new Date() } });
        return job;
      };

      try {
        expect(await recovery.recoverOnce()).toEqual([action(runId, 'start', 'job-added')]);
      } finally {
        delete queue.add;
      }

      expect(messagesOf(await findNode(runId, 'start'))).toEqual(['queued']);
    }));

  it('a retry of a failed node (open point (a)) writes the retry line after its "failed" line', () =>
    withSetup(async ({ queue, deadLetters, recovery, startWorker }) => {
      await startWorker({ workerDeadLetters: failingOnce(deadLetters) });
      const runId = await startTestRun(flakyChain, queue);
      await waitForJobState(queue, jobIdFor(runId, 'flaky'), 'failed');

      await recovery.recoverOnce();
      await waitForRun(runId);

      const flaky = await findNode(runId, 'flaky');
      expect(messagesOf(flaky)).toEqual([
        'queued',
        'attempt 1 of 1 started',
        'failed: Error: Flaky: planned failure (attempt 1 of 99)',
        'recovery: retrying the failed job (1 of 3)',
      ]);
      expect(flaky.logs.at(-1).level).toBe('warn');
      expect(flaky.state).toBe('failed');
      const run = await Run.findById(runId).lean();
      expect(messagesOf(run)).toEqual(['run started (trigger: manual)', 'run failed']);
    }), WORKER_TEST_MS);

  it('(a) after a recovery retry the attempt numbers start again at 1 (resetAttemptsMade)', () =>
    withSetup(async ({ queue, recovery, startWorker }) => {
      await startWorker({ registry: unrecoverableLooking });
      const runId = await startTestRun(boomChain, queue);
      const boomJob = jobIdFor(runId, 'boom');
      await waitForJobState(queue, boomJob, 'failed');
      expect((await queue.getJob(boomJob)).attemptsMade).toBe(1);

      expect(await recovery.recoverOnce()).toEqual([action(runId, 'boom', 'job-retried')]);
      await waitForJobState(queue, boomJob, 'failed');

      const failedAttempt = 'attempt 1 of 4 failed, retrying: UnrecoverableError: looks unrecoverable';
      expect(messagesOf(await findNode(runId, 'boom'))).toEqual([
        'queued',
        'attempt 1 of 4 started',
        failedAttempt,
        'recovery: retrying the failed job (1 of 3)',
        'attempt 1 of 4 started',
        failedAttempt,
      ]);
    }), WORKER_TEST_MS);

  it('soft give-up: failedReason is masked in error, lastError and the error line, with no "4 of 3" line', () =>
    withSetup(async ({ queue, deadLetters, recovery, startWorker }) => {
      await startWorker({ registry: leakyRegistry });
      const runId = await startTestRun(boomChain, queue);
      const boomJob = jobIdFor(runId, 'boom');
      await waitForJobState(queue, boomJob, 'failed');
      await NodeRun.updateOne({ runId, nodeId: 'boom' }, { $set: { recoveries: MAX_RECOVERIES } });

      expect(await recovery.recoverOnce()).toEqual([action(runId, 'boom', 'node-given-up')]);
      expect((await waitForRun(runId)).status).toBe('failed');

      const masked = 'gave up after 3 recoveries: connect to mongodb://***@db failed';
      const boom = await findNode(runId, 'boom');
      expect(boom).toMatchObject({
        state: 'failed',
        error: { name: 'RecoveryError', message: masked },
        lastError: { name: 'RecoveryError', message: masked },
        recoveries: 4,
      });
      expect(boom.logs.at(-1)).toEqual({
        at: boom.finishedAt,
        level: 'error',
        message: 'recovery: gave up after 3 recoveries, failed: connect to mongodb://***@db failed',
      });
      expect(messagesOf(boom).some((m) => m.includes('4 of 3'))).toBe(false);
      expect(JSON.stringify(boom)).not.toContain('secret');
      const [entry] = await deadLetters.getJobs(['waiting']);
      expect(entry.data.error.message).toBe(masked);
    }), WORKER_TEST_MS);

  it('hard give-up: the run gets the error line, the final node gets no new line', () =>
    withSetup(async ({ queue, recovery, startWorker }) => {
      await startWorker({ workerDeadLetters: brokenDeadLetters });
      const runId = await startTestRun(flakyChain, queue);
      await waitForJobState(queue, jobIdFor(runId, 'flaky'), 'failed');
      await NodeRun.updateOne({ runId, nodeId: 'flaky' }, { $set: { recoveries: MAX_RECOVERIES } });
      const linesBefore = (await findNode(runId, 'flaky')).logCount;

      expect(await recovery.recoverOnce()).toEqual([action(runId, 'flaky', 'run-given-up')]);

      const run = await Run.findById(runId).lean();
      expect(run.logs.at(-1)).toEqual({
        at: run.finishedAt,
        level: 'error',
        message: 'recovery: gave up on node "flaky" after 3 recoveries, run failed',
      });
      expect((await findNode(runId, 'flaky')).logCount).toBe(linesBefore);
    }), WORKER_TEST_MS);

  it('never started: the run gets "recovery: run never started, run failed" as an error', () =>
    withSetup(async ({ recovery }) => {
      const runId = await startTestRun(twoStep, idleQueue);
      await NodeRun.deleteMany({ runId });
      await makeOld(runId);

      await recovery.recoverOnce();

      const run = await Run.findById(runId).lean();
      expect(messagesOf(run)).toEqual(['run started (trigger: manual)', 'recovery: run never started, run failed']);
      expect(run.logs[1]).toMatchObject({ at: run.finishedAt, level: 'error' });
    }));

  it('backstop: the run gets "recovery: run failed (all nodes were final)" as a warning', () =>
    withSetup(async ({ recovery }) => {
      const runId = await startTestRun(flakyChain, idleQueue);
      const finishedAt = new Date('2026-01-01T00:00:00Z');
      await NodeRun.updateOne({ runId, nodeId: 'start' }, { $set: { state: 'success', finishedAt } });
      await NodeRun.updateOne(
        { runId, nodeId: 'flaky' },
        { $set: { state: 'failed', queuedAt: finishedAt, error: { name: 'Error', message: 'boom' }, attempts: 1, finishedAt } },
      );
      await NodeRun.updateOne({ runId, nodeId: 'after' }, { $set: { state: 'skipped', finishedAt } });

      await recovery.recoverOnce();

      const run = await Run.findById(runId).lean();
      expect(run.logs.at(-1)).toEqual({
        at: run.finishedAt,
        level: 'warn',
        message: 'recovery: run failed (all nodes were final)',
      });
    }));
});
