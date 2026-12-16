import { describe, it, expect, vi, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { UnrecoverableError } from 'bullmq';
import { Run } from '../server/models/run.js';
import { NodeRun } from '../server/models/nodeRun.js';
import { jobIdFor, DLQ_JOB_NAME } from '../server/queue.js';
import { createWorkflow } from '../server/services/workflowService.js';
import { startRun } from '../server/services/runService.js';
import { executors } from '../shared/executors/index.js';
import { triggers } from '../shared/triggers/index.js';
import { createJobHandler, NODE_TIMEOUT_MS } from '../worker/nodeWorker.js';
import { PermanentNodeError } from '../shared/nodeErrors.js';
import { Record } from '../server/models/record.js';
import { createRecordService } from '../server/services/recordService.js';
import { createHttpClient } from '../server/services/httpClient.js';
import { createEmailService } from '../server/services/emailService.js';
import { testServices, loadFixture, useMockApi } from './helpers/fixtures.js';
import { useMemoryMongo } from './helpers/memoryMongo.js';

useMemoryMongo();
const mock = useMockApi();

afterEach(() => {
  vi.restoreAllMocks();
});

const fixture = (name) => loadFixture(name, { mockUrl: mock.url });
const newId = () => new mongoose.Types.ObjectId();
const noSleep = () => ({ sleep: vi.fn(async () => {}) });

const MAX_JOBS = 100;

function fakeQueue() {
  const all = [];
  const waiting = [];
  return {
    all,
    waiting,
    async add(name, data, opts) {
      const existing = all.find((job) => job.id === opts.jobId);
      if (existing) return existing;
      const job = { id: opts.jobId, name, data: structuredClone(data), opts, attemptsMade: 0 };
      all.push(job);
      waiting.push(job);
      return job;
    },
  };
}

function brokenQueue() {
  return { add: vi.fn().mockRejectedValue(new Error('Redis is down')) };
}

async function drain(handle, queue) {
  let handled = 0;
  while (queue.waiting.length > 0) {
    handled += 1;
    if (handled > MAX_JOBS) throw new Error(`drain: more than ${MAX_JOBS} jobs, stopping`);
    await handle(queue.waiting.shift());
  }
}

function countingSetup() {
  const calls = [];
  const registry = {};
  for (const [type, executor] of Object.entries(executors)) {
    registry[type] = {
      ...executor,
      execute: (input, config, context) => {
        calls.push(context.nodeId);
        return executor.execute(input, config, context);
      },
    };
  }
  const countedTriggers = {};
  for (const [type, trigger] of Object.entries(triggers)) {
    countedTriggers[type] = {
      start: (payload) => {
        calls.push(`trigger:${type}`);
        return trigger.start(payload);
      },
    };
  }
  return { calls, registry, triggers: countedTriggers };
}

async function setupQueuedRun(workflow, input, queue) {
  const saved = await createWorkflow({ name: 'test workflow', ...workflow });
  const { run } = await startRun(String(saved._id), input, { queue });
  return run._id;
}

async function nodesOf(runId) {
  const docs = await NodeRun.find({ runId }).lean();
  return Object.fromEntries(docs.map((doc) => [doc.nodeId, doc]));
}

async function statesOf(runId) {
  const nodes = await nodesOf(runId);
  return Object.fromEntries(Object.entries(nodes).map(([id, doc]) => [id, doc.state]));
}

function jobIdsFor(queue, nodeId) {
  return queue.all.filter((job) => job.data.nodeId === nodeId).map((job) => job.id);
}

const twoLeaves = {
  nodes: [
    { id: 'start', type: 'manual' },
    { id: 'a', type: 'transform', config: { set: { side: 'a' } } },
    { id: 'b', type: 'transform', config: { set: { side: 'b' } } },
  ],
  edges: [
    { source: 'start', target: 'a' },
    { source: 'start', target: 'b' },
  ],
};

const skipChain = {
  nodes: [
    { id: 'start', type: 'manual' },
    { id: 'cond', type: 'conditional', config: { path: 'go', operator: 'eq', value: true } },
    { id: 'a', type: 'transform', config: { set: { picked: 'a' } } },
    { id: 'b', type: 'transform', config: { set: { picked: 'b' } } },
    { id: 'c', type: 'transform', config: { set: { after: 'b' } } },
  ],
  edges: [
    { source: 'start', target: 'cond' },
    { source: 'cond', target: 'a', branch: 'true' },
    { source: 'cond', target: 'b', branch: 'false' },
    { source: 'b', target: 'c' },
  ],
};

describe('job handler: demo workflows', () => {
  it('fixture 4, Delhi (40): the true branch sends one email, the false branch is skipped, run success', async () => {
    const queue = fakeQueue();
    const services = { ...noSleep(), ...testServices() };
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services });
    const runId = await setupQueuedRun(fixture('workflow-4-branching.json'), { city: 'Delhi' }, queue);

    await drain(handle, queue);

    expect(await statesOf(runId)).toEqual({
      start: 'success',
      weather: 'success',
      isHot: 'success',
      alert: 'success',
      normalLog: 'skipped',
    });
    const nodes = await nodesOf(runId);
    expect(nodes.isHot.branch).toBe('true');
    expect(nodes.weather.output).toEqual({ status: 200, body: { city: 'Delhi', temperature: 40, unit: 'C' } });
    expect(nodes.alert.output).toEqual({
      to: 'ops@example.com',
      subject: 'Heat alert',
      messageId: expect.stringMatching(/^<.+>$/),
    });
    expect(services.email.sends).toHaveLength(1);
    expect(services.email.sends[0].idempotencyKey).toBe(`${runId}:alert`);
    expect(nodes.normalLog.queuedAt).toBeNull();
    expect(jobIdsFor(queue, 'normalLog')).toEqual([]);

    const run = await Run.findById(runId).lean();
    expect(run.status).toBe('success');
    expect(run.finishedAt).toBeInstanceOf(Date);
  });

  it('fixture 4, Oslo (5): the false branch runs, the true branch is skipped, no email', async () => {
    const queue = fakeQueue();
    const services = { ...noSleep(), ...testServices() };
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services });
    const runId = await setupQueuedRun(fixture('workflow-4-branching.json'), { city: 'Oslo' }, queue);

    await drain(handle, queue);

    expect(await statesOf(runId)).toMatchObject({ isHot: 'success', alert: 'skipped', normalLog: 'success' });
    expect((await nodesOf(runId)).normalLog.output).toEqual({ city: 'Oslo', temperature: 5, status: 'normal' });
    expect(services.email.sends).toEqual([]);
    expect((await Run.findById(runId).lean()).status).toBe('success');
  });

  it('fixture 5: flaky fails, the independent branch succeeds, merge lists the failure, one email, run failed', async () => {
    const queue = fakeQueue();
    const services = { ...noSleep(), ...testServices() };
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services });
    const runId = await setupQueuedRun(fixture('workflow-5-failure-isolation.json'), { orderId: 'A1' }, queue);

    await drain(handle, queue);

    expect(await statesOf(runId)).toEqual({
      start: 'success',
      flaky: 'failed',
      clean: 'success',
      merge: 'success',
      notify: 'success',
    });
    const nodes = await nodesOf(runId);
    expect(nodes.flaky.error.message).toContain('planned failure (attempt 1 of 99)');
    expect(nodes.merge.output).toEqual({
      outputs: { clean: { orderId: 'A1', checked: true } },
      failed: ['flaky'],
      skipped: [],
    });
    expect(nodes.notify.output).toEqual({
      to: 'ops@example.com',
      subject: 'Partial results',
      messageId: expect.stringMatching(/^<.+>$/),
    });
    expect(services.email.sends).toHaveLength(1);
    expect(JSON.parse(services.email.sends[0].text)).toEqual(nodes.merge.output);
    expect((await Run.findById(runId).lean()).status).toBe('failed');
  });

  it('fixture 1 with a fake sleep: all five nodes succeed in order, one row and one email', async () => {
    const queue = fakeQueue();
    const services = { ...noSleep(), ...testServices() };
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services });
    const input = { orderId: 'A1', customer: { email: 'a@example.com' }, amount: 10 };
    const runId = await setupQueuedRun(fixture('workflow-1-linear-basics.json'), input, queue);

    await drain(handle, queue);

    expect(Object.values(await statesOf(runId))).toEqual(Array(5).fill('success'));
    expect(services.sleep).toHaveBeenCalledTimes(1);
    expect(services.sleep).toHaveBeenCalledWith(2000);
    expect(queue.all.map((job) => job.data.nodeId)).toEqual(['start', 'shape', 'wait', 'saveOrder', 'notify']);
    const order = { orderId: 'A1', email: 'a@example.com', amount: 10 };
    const rows = await Record.find({ runId }).lean();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ nodeId: 'saveOrder', table: 'orders', data: order });
    expect(services.email.sends).toEqual([
      {
        to: 'a@example.com',
        subject: 'Order received',
        text: JSON.stringify(order, null, 2),
        idempotencyKey: `${runId}:notify`,
      },
    ]);
    expect((await nodesOf(runId)).notify.output).toEqual({
      to: 'a@example.com',
      subject: 'Order received',
      messageId: expect.stringMatching(/^<.+>$/),
    });
    expect((await Run.findById(runId).lean()).status).toBe('success');
  });

  it("fixture 1: only the Delay node's job gets a delay, its ms", async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services: { ...noSleep(), ...testServices() } });
    const input = { orderId: 'A1', customer: { email: 'a@example.com' }, amount: 10 };
    await setupQueuedRun(fixture('workflow-1-linear-basics.json'), input, queue);

    await drain(handle, queue);

    const delays = Object.fromEntries(queue.all.map((job) => [job.data.nodeId, job.opts.delay]));
    expect(delays).toEqual({ start: undefined, shape: undefined, wait: 2000, saveOrder: undefined, notify: undefined });
  });

  it('with no sleep passed in, the worker does not wait itself: a 24 hour Delay finishes at once', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, deadLetters: fakeQueue() });
    const runId = await setupQueuedRun(
      {
        nodes: [
          { id: 'start', type: 'manual' },
          { id: 'wait', type: 'delay', config: { ms: 86_400_000 } },
        ],
        edges: [{ source: 'start', target: 'wait' }],
      },
      { a: 1 },
      queue,
    );

    await drain(handle, queue);

    expect(await statesOf(runId)).toEqual({ start: 'success', wait: 'success' });
    expect((await nodesOf(runId)).wait.output).toEqual({ a: 1 });
    expect(jobIdsFor(queue, 'wait')).toHaveLength(1);
    expect(queue.all.find((job) => job.data.nodeId === 'wait').opts.delay).toBe(86_400_000);
  });
});

describe('job handler: safe to run twice', () => {
  it('handling every job again executes nothing again, adds no job or DLQ entry and changes no finishedAt', async () => {
    const queue = fakeQueue();
    const deadLetters = fakeQueue();
    const counting = countingSetup();
    const services = { ...noSleep(), ...testServices() };
    const handle = createJobHandler({ queue, deadLetters, registry: counting.registry, triggers: counting.triggers, services });
    const runId = await setupQueuedRun(fixture('workflow-5-failure-isolation.json'), { orderId: 'A1' }, queue);
    await drain(handle, queue);
    expect(services.email.sends).toHaveLength(1);

    const callsBefore = [...counting.calls];
    const jobsBefore = queue.all.length;
    const nodesBefore = await nodesOf(runId);
    const runBefore = await Run.findById(runId).lean();
    expect(deadLetters.all).toHaveLength(1);

    for (const job of [...queue.all]) await handle(job);

    expect(callsBefore).toHaveLength(5);
    expect(counting.calls).toEqual(callsBefore);
    expect(queue.all).toHaveLength(jobsBefore);
    expect(queue.waiting).toHaveLength(0);
    expect(deadLetters.all).toHaveLength(1);
    expect(services.email.sends).toHaveLength(1);
    const nodesAfter = await nodesOf(runId);
    for (const id of Object.keys(nodesBefore)) {
      expect(nodesAfter[id].finishedAt).toEqual(nodesBefore[id].finishedAt);
    }
    expect((await Run.findById(runId).lean()).finishedAt).toEqual(runBefore.finishedAt);
  });

  it('two last nodes finishing at the same time write the run status exactly once', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services: noSleep() });
    const runId = await setupQueuedRun(twoLeaves, null, queue);
    await handle(queue.waiting.shift());
    expect(queue.waiting.map((job) => job.data.nodeId)).toEqual(['a', 'b']);

    const realUpdateOne = Run.updateOne.bind(Run);
    const matched = [];
    vi.spyOn(Run, 'updateOne').mockImplementation(async (...args) => {
      const result = await realUpdateOne(...args);
      matched.push(result.matchedCount);
      return result;
    });

    await Promise.all(queue.waiting.splice(0).map((job) => handle(job)));

    expect(matched.length).toBeGreaterThanOrEqual(1);
    expect(matched.filter((count) => count === 1)).toHaveLength(1);
    expect((await Run.findById(runId).lean()).status).toBe('success');
  });

  it('two Merge parents finishing at the same time queue the merge exactly once', async () => {
    const queue = fakeQueue();
    const counting = countingSetup();
    const handle = createJobHandler({
      queue,
      deadLetters: fakeQueue(),
      registry: counting.registry,
      triggers: counting.triggers,
      services: { ...noSleep(), ...testServices() },
    });
    const runId = await setupQueuedRun(fixture('workflow-5-failure-isolation.json'), { orderId: 'A1' }, queue);
    await handle(queue.waiting.shift());
    expect(queue.waiting.map((job) => job.data.nodeId).sort()).toEqual(['clean', 'flaky']);

    await Promise.all(queue.waiting.splice(0).map((job) => handle(job)));

    expect(jobIdsFor(queue, 'merge')).toEqual([jobIdFor(runId, 'merge')]);
    expect(queue.waiting.map((job) => job.data.nodeId)).toEqual(['merge']);
    await drain(handle, queue);
    expect(counting.calls.filter((id) => id === 'merge')).toHaveLength(1);
    expect((await Run.findById(runId).lean()).status).toBe('failed');
  });

  it('a node left running by a crashed worker is executed again and the run finishes', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services: { ...noSleep(), ...testServices() } });
    const runId = await setupQueuedRun(fixture('workflow-4-branching.json'), { city: 'Delhi' }, queue);
    const crashedAt = new Date(Date.now() - 60_000);
    await NodeRun.updateOne({ runId, nodeId: 'start' }, { $set: { state: 'running', startedAt: crashedAt } });

    await drain(handle, queue);

    const start = (await nodesOf(runId)).start;
    expect(start.state).toBe('success');
    expect(start.startedAt.getTime()).toBeGreaterThan(crashedAt.getTime());
    expect((await Run.findById(runId).lean()).status).toBe('success');
  });
});

describe('job handler: failures and healing', () => {
  it('a database error makes the handler throw and the run stays running', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services: { ...noSleep(), ...testServices() } });
    const runId = await setupQueuedRun(fixture('workflow-4-branching.json'), { city: 'Delhi' }, queue);
    vi.spyOn(NodeRun, 'updateOne').mockRejectedValueOnce(new Error('db down'));

    const err = await handle(queue.waiting.shift()).catch((e) => e);
    expect(err.message).toBe('db down');
    expect(err).not.toBeInstanceOf(UnrecoverableError);

    expect((await nodesOf(runId)).start.state).toBe('pending');
    expect((await Run.findById(runId).lean()).status).toBe('running');
  });

  it('stopped right after a claim: the same job handled again adds the lost job and the run finishes', async () => {
    const queue = fakeQueue();
    const services = { ...noSleep(), ...testServices() };
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services });
    const broken = brokenQueue();
    const brokenHandle = createJobHandler({ queue: broken, deadLetters: fakeQueue(), services });
    const runId = await setupQueuedRun(fixture('workflow-4-branching.json'), { city: 'Delhi' }, queue);
    const startJob = queue.waiting[0];

    await expect(brokenHandle(startJob)).rejects.toThrow('Redis is down');

    expect(await nodesOf(runId)).toMatchObject({
      start: { state: 'success' },
      weather: { state: 'pending', queuedAt: expect.any(Date) },
    });
    expect(jobIdsFor(queue, 'weather')).toEqual([]);

    await drain(handle, queue);

    expect(jobIdsFor(queue, 'weather')).toEqual([jobIdFor(runId, 'weather')]);
    expect(await statesOf(runId)).toMatchObject({ weather: 'success', alert: 'success', normalLog: 'skipped' });
    expect((await Run.findById(runId).lean()).status).toBe('success');
  });

  it('throws a clear UnrecoverableError when the run does not exist', async () => {
    const handle = createJobHandler({ queue: fakeQueue(), deadLetters: fakeQueue(), services: noSleep() });
    const runId = String(newId());

    const err = await handle({ data: { runId, nodeId: 'start' }, attemptsMade: 0 }).catch((e) => e);
    expect(err).toBeInstanceOf(UnrecoverableError);
    expect(err.message).toBe(`run ${runId} not found`);
  });

  it('throws a clear UnrecoverableError when the node is not in the run snapshot', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services: noSleep() });
    const runId = await setupQueuedRun(twoLeaves, null, queue);

    const err = await handle({ data: { runId: String(runId), nodeId: 'ghost' }, attemptsMade: 0 }).catch((e) => e);
    expect(err).toBeInstanceOf(UnrecoverableError);
    expect(err.message).toBe(`run ${runId}: node "ghost" is not in the run's snapshot`);
  });

  it('throws a clear UnrecoverableError when a NodeRun is missing, before changing anything', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services: noSleep() });
    const runId = await setupQueuedRun(twoLeaves, null, queue);
    await NodeRun.deleteOne({ runId, nodeId: 'b' });

    const err = await handle(queue.waiting.shift()).catch((e) => e);
    expect(err).toBeInstanceOf(UnrecoverableError);
    expect(err.message).toBe(`run ${runId}: NodeRun for node "b" is missing`);
    expect((await nodesOf(runId)).start.state).toBe('pending');
  });
});

const flakyChain = (config) => ({
  nodes: [
    { id: 'start', type: 'manual' },
    { id: 'flaky', type: 'flaky', config },
    { id: 'after', type: 'transform', config: { set: { done: true } } },
  ],
  edges: [
    { source: 'start', target: 'flaky' },
    { source: 'flaky', target: 'after' },
  ],
});

function attemptOf(job, attemptsMade) {
  return { ...job, attemptsMade };
}

describe('job handler: retries', () => {
  it('attempts 1 to 3 of 4 throw and keep the node running; attempt 4 saves failed and the DAG continues', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services: noSleep() });
    const runId = await setupQueuedRun(flakyChain({ failTimes: 99 }), { orderId: 'A1' }, queue);
    await handle(queue.waiting.shift());
    const flakyJob = queue.waiting.shift();
    expect(flakyJob.opts.attempts).toBe(4);

    for (const attemptsMade of [0, 1, 2]) {
      const err = await handle(attemptOf(flakyJob, attemptsMade)).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err.message).toBe(`Flaky: planned failure (attempt ${attemptsMade + 1} of 99)`);
      expect(err).not.toBeInstanceOf(UnrecoverableError);
      const flaky = (await nodesOf(runId)).flaky;
      expect(flaky).toMatchObject({
        state: 'running',
        attempts: attemptsMade + 1,
        error: null,
        lastError: { name: 'Error', message: `Flaky: planned failure (attempt ${attemptsMade + 1} of 99)` },
        finishedAt: null,
      });
      expect(queue.waiting).toHaveLength(0);
      expect((await Run.findById(runId).lean()).status).toBe('running');
    }

    await handle(attemptOf(flakyJob, 3));

    const nodes = await nodesOf(runId);
    const last = { name: 'Error', message: 'Flaky: planned failure (attempt 4 of 99)' };
    expect(nodes.flaky).toMatchObject({ state: 'failed', attempts: 4, error: last, lastError: last });
    expect(nodes.flaky.finishedAt).toBeInstanceOf(Date);
    expect(nodes.after.state).toBe('skipped');
    expect((await Run.findById(runId).lean()).status).toBe('failed');
  });

  it('Flaky with failTimes 2 succeeds on attempt 3, keeps the last error, and the run succeeds', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services: noSleep() });
    const runId = await setupQueuedRun(flakyChain({ failTimes: 2 }), { orderId: 'A1' }, queue);
    await handle(queue.waiting.shift());
    const flakyJob = queue.waiting.shift();

    await expect(handle(attemptOf(flakyJob, 0))).rejects.toThrow('attempt 1 of 2');
    await expect(handle(attemptOf(flakyJob, 1))).rejects.toThrow('attempt 2 of 2');
    await handle(attemptOf(flakyJob, 2));
    await drain(handle, queue);

    const nodes = await nodesOf(runId);
    expect(nodes.flaky).toMatchObject({
      state: 'success',
      attempts: 3,
      error: null,
      lastError: { name: 'Error', message: 'Flaky: planned failure (attempt 2 of 2)' },
      output: { orderId: 'A1' },
    });
    expect(nodes.after.state).toBe('success');
    expect((await Run.findById(runId).lean()).status).toBe('success');
  });

  it('startedAt is the start of the latest attempt', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services: noSleep() });
    const runId = await setupQueuedRun(flakyChain({ failTimes: 1 }), null, queue);
    await handle(queue.waiting.shift());
    const flakyJob = queue.waiting.shift();

    await expect(handle(attemptOf(flakyJob, 0))).rejects.toThrow('attempt 1 of 1');
    const firstStart = (await nodesOf(runId)).flaky.startedAt;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await handle(attemptOf(flakyJob, 1));

    const flaky = (await nodesOf(runId)).flaky;
    expect(flaky.state).toBe('success');
    expect(flaky.startedAt.getTime()).toBeGreaterThan(firstStart.getTime());
  });

  it('an undeclared branch is final on attempt 1, even with attempts left', async () => {
    const queue = fakeQueue();
    const registry = {
      ...executors,
      conditional: { ...executors.conditional, execute: () => ({ branch: 'maybe', output: null }) },
    };
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), registry, services: noSleep() });
    const runId = await setupQueuedRun(skipChain, { go: true }, queue);
    await handle(queue.waiting.shift());
    const condJob = queue.waiting.shift();
    expect(condJob.opts.attempts).toBe(4);

    await handle(condJob);

    const nodes = await nodesOf(runId);
    expect(nodes.cond).toMatchObject({ state: 'failed', attempts: 1 });
    expect(nodes.cond.error.message).toMatch(/undeclared branch "maybe"/);
    expect(await statesOf(runId)).toMatchObject({ a: 'skipped', b: 'skipped', c: 'skipped' });
    expect((await Run.findById(runId).lean()).status).toBe('failed');
  });

  it('bad input (a parent output that is not plain JSON) is final on attempt 1', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services: noSleep() });
    const runId = await setupQueuedRun(twoLeaves, null, queue);
    await handle(queue.waiting.shift());
    await NodeRun.updateOne({ runId, nodeId: 'start' }, { $set: { output: { when: new Date(0) } } });
    const aJob = queue.waiting.find((job) => job.data.nodeId === 'a');
    expect(aJob.opts.attempts).toBe(4);

    await handle(aJob);

    const a = (await nodesOf(runId)).a;
    expect(a).toMatchObject({ state: 'failed', attempts: 1 });
    expect(a.error.message).toMatch(/^input must be plain JSON data: /);
  });

  it('a job without opts counts as one attempt, so a failure is final at once', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services: noSleep() });
    const runId = await setupQueuedRun(flakyChain({ failTimes: 99 }), null, queue);
    await handle(queue.waiting.shift());
    const { opts, ...withoutOpts } = queue.waiting.shift();
    expect(opts.attempts).toBe(4);

    await handle(withoutOpts);

    expect((await nodesOf(runId)).flaky).toMatchObject({ state: 'failed', attempts: 1 });
  });
});

describe('job handler: node timeout and non-retryable errors', () => {
  const hangingFlaky = { ...executors, flaky: { ...executors.flaky, execute: () => new Promise(() => {}) } };
  const timeoutError = { name: 'NodeTimeoutError', message: 'node timed out after 50 ms' };

  it('the node timeout is 60000 ms', () => {
    expect(NODE_TIMEOUT_MS).toBe(60000);
  });

  it('a timeout with attempts left keeps the node running, saves it as lastError and throws for a retry', async () => {
    const queue = fakeQueue();
    const deadLetters = fakeQueue();
    const handle = createJobHandler({
      queue,
      deadLetters,
      registry: hangingFlaky,
      services: noSleep(),
      nodeTimeoutMs: 50,
    });
    const runId = await setupQueuedRun(flakyChain({ failTimes: 99 }), null, queue);
    await handle(queue.waiting.shift());
    const flakyJob = queue.waiting.shift();
    expect(flakyJob.opts.attempts).toBe(4);

    const err = await handle(flakyJob).catch((e) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(UnrecoverableError);
    expect(err).toMatchObject(timeoutError);
    expect((await nodesOf(runId)).flaky).toMatchObject({
      state: 'running',
      attempts: 1,
      error: null,
      lastError: timeoutError,
      finishedAt: null,
    });
    expect(deadLetters.all).toHaveLength(0);
    expect((await Run.findById(runId).lean()).status).toBe('running');
  });

  it('a timeout on the last attempt saves failed with the timeout error, adds a DLQ entry and the DAG continues', async () => {
    const queue = fakeQueue();
    const deadLetters = fakeQueue();
    const handle = createJobHandler({
      queue,
      deadLetters,
      registry: hangingFlaky,
      services: noSleep(),
      nodeTimeoutMs: 50,
    });
    const runId = await setupQueuedRun(flakyChain({ failTimes: 99 }), null, queue);
    await handle(queue.waiting.shift());
    const flakyJob = queue.waiting.shift();

    await handle(attemptOf(flakyJob, 3));

    const nodes = await nodesOf(runId);
    expect(nodes.flaky).toMatchObject({ state: 'failed', attempts: 4, error: timeoutError });
    expect(nodes.after.state).toBe('skipped');
    expect(deadLetters.all).toHaveLength(1);
    expect(deadLetters.all[0].data).toMatchObject({ nodeId: 'flaky', error: timeoutError, attempts: 4 });
    expect((await Run.findById(runId).lean()).status).toBe('failed');
  });

  it('a PermanentNodeError fails the node at once on attempt 1 of 4, with a DLQ entry', async () => {
    const queue = fakeQueue();
    const deadLetters = fakeQueue();
    const registry = {
      ...executors,
      flaky: {
        ...executors.flaky,
        execute() {
          throw new PermanentNodeError('HTTP 404');
        },
      },
    };
    const handle = createJobHandler({ queue, deadLetters, registry, services: noSleep() });
    const runId = await setupQueuedRun(flakyChain({ failTimes: 99 }), null, queue);
    await handle(queue.waiting.shift());
    const flakyJob = queue.waiting.shift();
    expect(flakyJob.opts.attempts).toBe(4);

    await handle(flakyJob);

    const permanent = { name: 'PermanentNodeError', message: 'HTTP 404' };
    const nodes = await nodesOf(runId);
    expect(nodes.flaky).toMatchObject({ state: 'failed', attempts: 1, error: permanent });
    expect(nodes.after.state).toBe('skipped');
    expect(deadLetters.all).toHaveLength(1);
    expect(deadLetters.all[0].data).toMatchObject({ nodeId: 'flaky', error: permanent, attempts: 1 });
    expect((await Run.findById(runId).lean()).status).toBe('failed');
  });

  it('a Delay of 120000 ms is a delayed job, so the worker path finishes it at once, without a timeout', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), nodeTimeoutMs: 50 });
    const workflow = {
      nodes: [
        { id: 'start', type: 'manual' },
        { id: 'wait', type: 'delay', config: { ms: 120000 } },
        { id: 'after', type: 'transform', config: { set: { done: true } } },
      ],
      edges: [
        { source: 'start', target: 'wait' },
        { source: 'wait', target: 'after' },
      ],
    };
    const runId = await setupQueuedRun(workflow, { orderId: 'A1' }, queue);

    await drain(handle, queue);

    const waitJob = queue.all.find((job) => job.data.nodeId === 'wait');
    expect(waitJob.opts.delay).toBe(120000);
    const nodes = await nodesOf(runId);
    expect(nodes.wait).toMatchObject({ state: 'success', attempts: 1, error: null, lastError: null });
    expect(nodes.after.state).toBe('success');
    expect((await Run.findById(runId).lean()).status).toBe('success');
  });
});

describe('job handler: Database Write with the real record service', () => {
  const saveChain = {
    nodes: [
      { id: 'start', type: 'manual' },
      { id: 'save', type: 'databaseWrite', config: { table: 'orders', mapping: { orderId: 'orderId' } } },
      { id: 'after', type: 'transform', config: { mapping: { orderId: 'orderId' }, set: { saved: true } } },
    ],
    edges: [
      { source: 'start', target: 'save' },
      { source: 'save', target: 'after' },
    ],
  };

  function countingDb() {
    const real = createRecordService();
    const writeRecord = vi.fn((args) => real.writeRecord(args));
    return { writeRecord };
  }

  it('writes one row and passes its input on to the next node', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services: { db: countingDb() } });
    const runId = await setupQueuedRun(saveChain, { orderId: 'A1', note: 'x' }, queue);

    await drain(handle, queue);

    const rows = await Record.find({ runId }).lean();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ nodeId: 'save', table: 'orders', data: { orderId: 'A1' } });
    const nodes = await nodesOf(runId);
    expect(nodes.save).toMatchObject({ state: 'success', output: { orderId: 'A1', note: 'x' } });
    expect(nodes.after.output).toEqual({ orderId: 'A1', saved: true });
    expect((await Run.findById(runId).lean()).status).toBe('success');
  });

  it('a redelivery after the write but before success was saved writes again with the same key: still one row', async () => {
    const queue = fakeQueue();
    const db = countingDb();
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services: { db } });
    const runId = await setupQueuedRun(saveChain, { orderId: 'A1' }, queue);
    await handle(queue.waiting.shift());
    const saveJob = queue.waiting.shift();

    await handle(saveJob);
    await NodeRun.updateOne(
      { runId, nodeId: 'save' },
      { $set: { state: 'running', output: null, finishedAt: null } },
    );
    await handle(saveJob);

    expect(db.writeRecord).toHaveBeenCalledTimes(2);
    expect(db.writeRecord.mock.calls[0][0]).toEqual(db.writeRecord.mock.calls[1][0]);
    expect(await Record.countDocuments({ runId })).toBe(1);
    expect((await nodesOf(runId)).save.state).toBe('success');
  });

  it('a final node is not executed again on redelivery, so nothing is written twice', async () => {
    const queue = fakeQueue();
    const db = countingDb();
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services: { db } });
    const runId = await setupQueuedRun(saveChain, { orderId: 'A1' }, queue);
    await handle(queue.waiting.shift());
    const saveJob = queue.waiting.shift();

    await handle(saveJob);
    await handle(saveJob);

    expect(db.writeRecord).toHaveBeenCalledTimes(1);
    expect(await Record.countDocuments({ runId })).toBe(1);
  });
});

describe('job handler: HTTP Request with the real client and the mock API', () => {
  const weatherBranch = () => ({
    nodes: [
      { id: 'start', type: 'manual' },
      { id: 'weather', type: 'httpRequest', config: { method: 'GET', url: `${mock.url}/weather`, query: { city: 'city' } } },
      { id: 'isHot', type: 'conditional', config: { path: 'body.temperature', operator: 'gt', value: 35 } },
      { id: 'alert', type: 'transform', config: { set: { alert: true } } },
      { id: 'normal', type: 'transform', config: { set: { alert: false } } },
    ],
    edges: [
      { source: 'start', target: 'weather' },
      { source: 'weather', target: 'isHot' },
      { source: 'isHot', target: 'alert', branch: 'true' },
      { source: 'isHot', target: 'normal', branch: 'false' },
    ],
  });

  const realHttp = () => ({ http: createHttpClient({ allowLocalHttp: true }) });

  it('Delhi: the response feeds the Conditional, the true branch runs, the false branch is skipped', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services: realHttp() });
    const runId = await setupQueuedRun(weatherBranch(), { city: 'Delhi' }, queue);

    await drain(handle, queue);

    expect(await statesOf(runId)).toEqual({
      start: 'success',
      weather: 'success',
      isHot: 'success',
      alert: 'success',
      normal: 'skipped',
    });
    const nodes = await nodesOf(runId);
    expect(nodes.weather.output).toEqual({ status: 200, body: { city: 'Delhi', temperature: 40, unit: 'C' } });
    expect(nodes.isHot.branch).toBe('true');
    expect((await Run.findById(runId).lean()).status).toBe('success');
  });

  it('Paris: a 404 fails the node on attempt 1 of 4 with one DLQ entry, its children are skipped', async () => {
    const queue = fakeQueue();
    const deadLetters = fakeQueue();
    const handle = createJobHandler({ queue, deadLetters, services: realHttp() });
    const runId = await setupQueuedRun(weatherBranch(), { city: 'Paris' }, queue);

    await drain(handle, queue);

    const weatherJob = queue.all.find((job) => job.data.nodeId === 'weather');
    expect(weatherJob.opts.attempts).toBe(4);
    const notFound = {
      name: 'PermanentNodeError',
      message: `HTTP Request: GET ${new URL(mock.url).host}/weather returned 404`,
    };
    const nodes = await nodesOf(runId);
    expect(nodes.weather).toMatchObject({ state: 'failed', attempts: 1, error: notFound });
    expect(await statesOf(runId)).toMatchObject({ isHot: 'skipped', alert: 'skipped', normal: 'skipped' });
    expect(deadLetters.all).toHaveLength(1);
    expect(deadLetters.all[0].data).toMatchObject({ nodeId: 'weather', nodeType: 'httpRequest', error: notFound, attempts: 1 });
    expect((await Run.findById(runId).lean()).status).toBe('failed');
  });
});

describe('job handler: Send Email with the real email service on the JSON transport', () => {
  const notifyChain = {
    nodes: [
      { id: 'start', type: 'manual' },
      { id: 'notify', type: 'sendEmail', config: { to: 'ops@example.com', subject: 'Order received' } },
      { id: 'after', type: 'transform', config: { set: { done: true } } },
    ],
    edges: [
      { source: 'start', target: 'notify' },
      { source: 'notify', target: 'after' },
    ],
  };

  function countingEmail() {
    const real = createEmailService({ from: 'me@example.com', transport: { jsonTransport: true } });
    const send = vi.fn((args) => real.send(args));
    return { send };
  }

  it('sends one email and saves { to, subject, messageId } as the output', async () => {
    const queue = fakeQueue();
    const email = countingEmail();
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services: { email } });
    const runId = await setupQueuedRun(notifyChain, { orderId: 'A1' }, queue);

    await drain(handle, queue);

    expect(email.send).toHaveBeenCalledTimes(1);
    expect(email.send.mock.calls[0][0]).toMatchObject({
      to: 'ops@example.com',
      subject: 'Order received',
      text: '{\n  "orderId": "A1"\n}',
      idempotencyKey: `${runId}:notify`,
    });
    const nodes = await nodesOf(runId);
    expect(nodes.notify).toMatchObject({
      state: 'success',
      output: { to: 'ops@example.com', subject: 'Order received', messageId: expect.stringMatching(/^<.+>$/) },
    });
    expect(nodes.after.state).toBe('success');
    expect((await Run.findById(runId).lean()).status).toBe('success');
  });

  it('a redelivery after the send but before success was saved sends again with the same key (at-least-once)', async () => {
    const queue = fakeQueue();
    const email = countingEmail();
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services: { email } });
    const runId = await setupQueuedRun(notifyChain, { orderId: 'A1' }, queue);
    await handle(queue.waiting.shift());
    const notifyJob = queue.waiting.shift();

    await handle(notifyJob);
    await NodeRun.updateOne(
      { runId, nodeId: 'notify' },
      { $set: { state: 'running', output: null, finishedAt: null } },
    );
    await handle(notifyJob);

    expect(email.send).toHaveBeenCalledTimes(2);
    expect(email.send.mock.calls[0][0].idempotencyKey).toBe(`${runId}:notify`);
    expect(email.send.mock.calls[1][0].idempotencyKey).toBe(`${runId}:notify`);
    expect((await nodesOf(runId)).notify.state).toBe('success');
  });

  it('with no email service the node fails on attempt 1 of 4 with one DLQ entry, and its child is skipped', async () => {
    const queue = fakeQueue();
    const deadLetters = fakeQueue();
    const handle = createJobHandler({ queue, deadLetters });
    const runId = await setupQueuedRun(notifyChain, { orderId: 'A1' }, queue);

    await drain(handle, queue);

    const notifyJob = queue.all.find((job) => job.data.nodeId === 'notify');
    expect(notifyJob.opts.attempts).toBe(4);
    const noService = { name: 'PermanentNodeError', message: 'Send Email: no email service configured' };
    const nodes = await nodesOf(runId);
    expect(nodes.notify).toMatchObject({ state: 'failed', attempts: 1, error: noService });
    expect(nodes.after.state).toBe('skipped');
    expect(deadLetters.all).toHaveLength(1);
    expect(deadLetters.all[0].data).toMatchObject({ nodeId: 'notify', nodeType: 'sendEmail', error: noService, attempts: 1 });
    expect((await Run.findById(runId).lean()).status).toBe('failed');
  });
});

describe('job handler: walking through skipped nodes', () => {
  it('a skipped node makes its own children skipped too', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services: noSleep() });
    const runId = await setupQueuedRun(skipChain, { go: true }, queue);

    await drain(handle, queue);

    expect(await statesOf(runId)).toEqual({ start: 'success', cond: 'success', a: 'success', b: 'skipped', c: 'skipped' });
    expect(queue.all.map((job) => job.data.nodeId)).toEqual(['start', 'cond', 'a']);
    expect((await Run.findById(runId).lean()).status).toBe('success');
  });

  it('finishes the walk when another worker skipped a node and crashed before its children', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services: noSleep() });
    const runId = await setupQueuedRun(skipChain, { go: true }, queue);
    queue.waiting.length = 0;
    const done = new Date();
    const set = (nodeId, fields) => NodeRun.updateOne({ runId, nodeId }, { $set: fields });
    await set('start', { state: 'success', output: { go: true }, finishedAt: done });
    await set('cond', { state: 'success', output: { go: true }, branch: 'true', queuedAt: done, finishedAt: done });
    await set('a', { queuedAt: done });
    await set('b', { state: 'skipped', finishedAt: done });

    await handle({ id: jobIdFor(runId, 'cond'), data: { runId: String(runId), nodeId: 'cond' }, attemptsMade: 0 });

    expect(await statesOf(runId)).toMatchObject({ b: 'skipped', c: 'skipped', a: 'pending' });
    expect(queue.waiting.map((job) => job.data.nodeId)).toEqual(['a']);
    await drain(handle, queue);
    expect(await statesOf(runId)).toMatchObject({ a: 'success' });
    expect((await Run.findById(runId).lean()).status).toBe('success');
  });
});

describe('job handler: dead-letter queue', () => {
  it('createJobHandler without a deadLetters queue throws a TypeError', () => {
    expect(() => createJobHandler({ queue: fakeQueue() })).toThrow(
      new TypeError('createJobHandler needs a deadLetters queue'),
    );
  });

  it('a final failure adds exactly one entry with the agreed data (fixture 5, retries 0)', async () => {
    const queue = fakeQueue();
    const deadLetters = fakeQueue();
    const handle = createJobHandler({ queue, deadLetters, services: { ...noSleep(), ...testServices() } });
    const runId = await setupQueuedRun(fixture('workflow-5-failure-isolation.json'), { orderId: 'A1' }, queue);

    await drain(handle, queue);

    const flaky = (await nodesOf(runId)).flaky;
    expect(deadLetters.all).toHaveLength(1);
    const [entry] = deadLetters.all;
    expect(entry.id).toBe(jobIdFor(runId, 'flaky'));
    expect(entry.name).toBe(DLQ_JOB_NAME);
    expect(entry.data).toEqual({
      runId: String(runId),
      nodeId: 'flaky',
      nodeType: 'flaky',
      error: { name: 'Error', message: 'Flaky: planned failure (attempt 1 of 99)' },
      attempts: 1,
      failedAt: flaky.finishedAt.toISOString(),
    });
  });

  it('success and skipped nodes add no entry (fixture 4)', async () => {
    const queue = fakeQueue();
    const deadLetters = fakeQueue();
    const handle = createJobHandler({ queue, deadLetters, services: { ...noSleep(), ...testServices() } });
    const runId = await setupQueuedRun(fixture('workflow-4-branching.json'), { city: 'Delhi' }, queue);

    await drain(handle, queue);

    expect(await statesOf(runId)).toMatchObject({ alert: 'success', normalLog: 'skipped' });
    expect(deadLetters.all).toHaveLength(0);
  });

  it('attempts with retries left add no entry; the last attempt adds one', async () => {
    const queue = fakeQueue();
    const deadLetters = fakeQueue();
    const handle = createJobHandler({ queue, deadLetters, services: noSleep() });
    const runId = await setupQueuedRun(flakyChain({ failTimes: 99 }), null, queue);
    await handle(queue.waiting.shift());
    const flakyJob = queue.waiting.shift();

    for (const attemptsMade of [0, 1, 2]) {
      await expect(handle(attemptOf(flakyJob, attemptsMade))).rejects.toThrow('planned failure');
      expect(deadLetters.all).toHaveLength(0);
    }
    await handle(attemptOf(flakyJob, 3));

    expect(deadLetters.all).toHaveLength(1);
    expect(deadLetters.all[0].data).toMatchObject({
      runId: String(runId),
      nodeId: 'flaky',
      attempts: 4,
      error: { message: 'Flaky: planned failure (attempt 4 of 99)' },
    });
  });

  it('a failure retrying cannot fix is filed on attempt 1 of 4', async () => {
    const queue = fakeQueue();
    const deadLetters = fakeQueue();
    const registry = {
      ...executors,
      conditional: { ...executors.conditional, execute: () => ({ branch: 'maybe', output: null }) },
    };
    const handle = createJobHandler({ queue, deadLetters, registry, services: noSleep() });
    const runId = await setupQueuedRun(skipChain, { go: true }, queue);
    await handle(queue.waiting.shift());
    const condJob = queue.waiting.shift();
    expect(condJob).toMatchObject({ attemptsMade: 0, opts: { attempts: 4 } });

    await handle(condJob);

    expect(deadLetters.all).toHaveLength(1);
    expect(deadLetters.all[0].data).toMatchObject({
      runId: String(runId),
      nodeId: 'cond',
      nodeType: 'conditional',
      attempts: 1,
      error: { message: expect.stringMatching(/undeclared branch "maybe"/) },
    });
  });

  it('healing: the node is saved failed before the entry and before its children; a redelivery adds the lost entry', async () => {
    const queue = fakeQueue();
    const deadLetters = fakeQueue();
    const handle = createJobHandler({ queue, deadLetters, services: noSleep() });
    const brokenHandle = createJobHandler({ queue, deadLetters: brokenQueue(), services: noSleep() });
    const runId = await setupQueuedRun(flakyChain({ failTimes: 99, retries: 0 }), null, queue);
    await handle(queue.waiting.shift());
    const flakyJob = queue.waiting.shift();

    await expect(brokenHandle(flakyJob)).rejects.toThrow('Redis is down');

    expect(await nodesOf(runId)).toMatchObject({
      flaky: { state: 'failed', attempts: 1 },
      after: { state: 'pending', queuedAt: null },
    });
    expect(deadLetters.all).toHaveLength(0);
    expect((await Run.findById(runId).lean()).status).toBe('running');

    await handle(flakyJob);

    expect(deadLetters.all).toHaveLength(1);
    expect(deadLetters.all[0].data).toMatchObject({ nodeId: 'flaky', attempts: 1 });
    expect(deadLetters.all[0].data.failedAt).toBe((await nodesOf(runId)).flaky.finishedAt.toISOString());
    expect(await statesOf(runId)).toEqual({ start: 'success', flaky: 'failed', after: 'skipped' });
    expect((await Run.findById(runId).lean()).status).toBe('failed');
  });
});

describe('job handler: log lines', () => {
  const messagesOf = (doc) => doc.logs.map((line) => line.message);
  const levelsOf = (doc) => doc.logs.map((line) => line.level);
  const throwingFlaky = (make) => ({ ...executors, flaky: { ...executors.flaky, execute: () => { throw make(); } } });

  async function firstJobsDone(handle, queue) {
    await handle(queue.waiting.shift());
    return queue.waiting.shift();
  }

  it('fixture 1: every node logs queued, started, success, each at its own field, and the run logs start and end', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services: { ...noSleep(), ...testServices() } });
    const input = { orderId: 'A1', customer: { email: 'a@example.com' }, amount: 10 };
    const runId = await setupQueuedRun(fixture('workflow-1-linear-basics.json'), input, queue);

    await drain(handle, queue);

    const nodes = await nodesOf(runId);
    for (const id of ['start', 'shape', 'wait', 'saveOrder', 'notify']) {
      const node = nodes[id];
      const queued = id === 'wait' ? 'queued, waits 2000 ms' : 'queued';
      expect(node.logCount).toBe(3);
      expect(node.logs).toEqual([
        { at: node.queuedAt, level: 'info', message: queued },
        { at: node.startedAt, level: 'info', message: 'attempt 1 of 4 started' },
        { at: node.finishedAt, level: 'info', message: 'success', preview: JSON.stringify(node.output) },
      ]);
    }
    expect(nodes.start.logs[2].preview).toBe(JSON.stringify(input));
    expect(nodes.shape.logs[2].preview).toBe('{"orderId":"A1","email":"a@example.com","amount":10}');

    const run = await Run.findById(runId).lean();
    expect(run.logCount).toBe(2);
    expect(run.logs).toEqual([
      { at: run.startedAt, level: 'info', message: 'run started (trigger: manual)' },
      { at: run.finishedAt, level: 'info', message: 'run success' },
    ]);
  });

  it('a Flaky retry logs each failed attempt as a warning, then the attempt that succeeds', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services: noSleep() });
    const runId = await setupQueuedRun(flakyChain({ failTimes: 2 }), { orderId: 'A1' }, queue);
    const flakyJob = await firstJobsDone(handle, queue);

    await handle(attemptOf(flakyJob, 0)).catch(() => {});
    await handle(attemptOf(flakyJob, 1)).catch(() => {});
    await handle(attemptOf(flakyJob, 2));
    await drain(handle, queue);

    const flaky = (await nodesOf(runId)).flaky;
    expect(messagesOf(flaky)).toEqual([
      'queued',
      'attempt 1 of 4 started',
      'attempt 1 of 4 failed, retrying: Error: Flaky: planned failure (attempt 1 of 2)',
      'attempt 2 of 4 started',
      'attempt 2 of 4 failed, retrying: Error: Flaky: planned failure (attempt 2 of 2)',
      'attempt 3 of 4 started',
      'success',
    ]);
    expect(levelsOf(flaky)).toEqual(['info', 'info', 'warn', 'info', 'warn', 'info', 'info']);
    expect(flaky.logCount).toBe(7);
  });

  it('all attempts failing: the last attempt logs "failed" as an error, the child "skipped", the run "run failed"', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services: noSleep() });
    const runId = await setupQueuedRun(flakyChain({ failTimes: 99 }), null, queue);
    const flakyJob = await firstJobsDone(handle, queue);

    for (const attemptsMade of [0, 1, 2]) await handle(attemptOf(flakyJob, attemptsMade)).catch(() => {});
    await handle(attemptOf(flakyJob, 3));

    const nodes = await nodesOf(runId);
    expect(messagesOf(nodes.flaky).slice(-2)).toEqual([
      'attempt 4 of 4 started',
      'failed: Error: Flaky: planned failure (attempt 4 of 99)',
    ]);
    expect(nodes.flaky.logs.at(-1)).toMatchObject({ level: 'error', at: nodes.flaky.finishedAt });
    expect(messagesOf(nodes.flaky).filter((m) => m.includes('retrying'))).toHaveLength(3);
    expect(nodes.after.logs).toEqual([{ at: nodes.after.finishedAt, level: 'info', message: 'skipped' }]);

    const run = await Run.findById(runId).lean();
    expect(run.logs.at(-1)).toEqual({ at: run.finishedAt, level: 'error', message: 'run failed' });
  });

  it('a PermanentNodeError logs one "failed" line on attempt 1 of 4, with no retry line', async () => {
    const queue = fakeQueue();
    const registry = throwingFlaky(() => new PermanentNodeError('HTTP 404'));
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), registry, services: noSleep() });
    const runId = await setupQueuedRun(flakyChain({ failTimes: 99 }), null, queue);
    const flakyJob = await firstJobsDone(handle, queue);

    await handle(flakyJob);

    const nodes = await nodesOf(runId);
    expect(messagesOf(nodes.flaky)).toEqual(['queued', 'attempt 1 of 4 started', 'failed: PermanentNodeError: HTTP 404']);
    expect(messagesOf(nodes.after)).toEqual(['skipped']);
  });

  it('a 2000-character error is cut to 500 characters in the log line, while the error field keeps all of it', async () => {
    const queue = fakeQueue();
    const long = 'e'.repeat(2000);
    const handle = createJobHandler({
      queue,
      deadLetters: fakeQueue(),
      registry: throwingFlaky(() => new PermanentNodeError(long)),
      services: noSleep(),
    });
    const runId = await setupQueuedRun(flakyChain({ failTimes: 99 }), null, queue);
    await handle(await firstJobsDone(handle, queue));

    const flaky = (await nodesOf(runId)).flaky;
    expect(flaky.error.message).toBe(long);
    const line = flaky.logs.at(-1).message;
    expect(line).toHaveLength(500);
    expect(line.startsWith('failed: PermanentNodeError: eee')).toBe(true);
    expect(line.endsWith('…')).toBe(true);
  });

  it('handling every job again after the run finished adds no line anywhere', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, deadLetters: fakeQueue(), services: noSleep() });
    const runId = await setupQueuedRun(twoLeaves, null, queue);
    await drain(handle, queue);
    const countsBefore = Object.fromEntries(Object.entries(await nodesOf(runId)).map(([id, n]) => [id, n.logCount]));
    const runBefore = await Run.findById(runId).lean();
    expect(runBefore.status).toBe('success');

    for (const job of [...queue.all]) await handle(job);

    const countsAfter = Object.fromEntries(Object.entries(await nodesOf(runId)).map(([id, n]) => [id, n.logCount]));
    expect(countsAfter).toEqual(countsBefore);
    expect(countsAfter).toEqual({ start: 3, a: 3, b: 3 });
    expect((await Run.findById(runId).lean()).logs).toEqual(runBefore.logs);
  });
});
