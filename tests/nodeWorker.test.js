import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import mongoose from 'mongoose';
import { Run } from '../server/models/run.js';
import { NodeRun } from '../server/models/nodeRun.js';
import { jobIdFor } from '../server/queue.js';
import { createWorkflow } from '../server/services/workflowService.js';
import { startRun } from '../server/services/runService.js';
import { executors } from '../shared/executors/index.js';
import { triggers } from '../shared/triggers/index.js';
import { createJobHandler } from '../worker/nodeWorker.js';
import { useMemoryMongo } from './helpers/memoryMongo.js';

useMemoryMongo();

afterEach(() => {
  vi.restoreAllMocks();
});

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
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
  it('fixture 4, temperature 40: the true branch runs, the false branch is skipped, run success', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, services: noSleep() });
    const runId = await setupQueuedRun(fixture('workflow-4-branching.json'), { city: 'Delhi', temperature: 40 }, queue);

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
    expect(nodes.alert.output).toEqual({ city: 'Delhi', temperature: 40, subject: 'Heat alert' });
    expect(nodes.normalLog.queuedAt).toBeNull();
    expect(jobIdsFor(queue, 'normalLog')).toEqual([]);

    const run = await Run.findById(runId).lean();
    expect(run.status).toBe('success');
    expect(run.finishedAt).toBeInstanceOf(Date);
  });

  it('fixture 4, temperature 20: the false branch runs, the true branch is skipped', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, services: noSleep() });
    const runId = await setupQueuedRun(fixture('workflow-4-branching.json'), { city: 'Oslo', temperature: 20 }, queue);

    await drain(handle, queue);

    expect(await statesOf(runId)).toMatchObject({ isHot: 'success', alert: 'skipped', normalLog: 'success' });
    expect((await nodesOf(runId)).normalLog.output).toEqual({ city: 'Oslo', status: 'normal' });
    expect((await Run.findById(runId).lean()).status).toBe('success');
  });

  it('fixture 5: flaky fails, the independent branch succeeds, merge lists the failure, run failed', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, services: noSleep() });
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
    expect(nodes.notify.output).toEqual({ orderId: 'A1', failedSteps: ['flaky'], subject: 'Partial results' });
    expect((await Run.findById(runId).lean()).status).toBe('failed');
  });

  it('fixture 1 with a fake sleep: all five nodes succeed in order and sleep gets 2000 ms', async () => {
    const queue = fakeQueue();
    const services = noSleep();
    const handle = createJobHandler({ queue, services });
    const input = { orderId: 'A1', customer: { email: 'a@example.com' }, amount: 10 };
    const runId = await setupQueuedRun(fixture('workflow-1-linear-basics.json'), input, queue);

    await drain(handle, queue);

    expect(Object.values(await statesOf(runId))).toEqual(Array(5).fill('success'));
    expect(services.sleep).toHaveBeenCalledTimes(1);
    expect(services.sleep).toHaveBeenCalledWith(2000);
    expect(queue.all.map((job) => job.data.nodeId)).toEqual(['start', 'shape', 'wait', 'saveOrder', 'notify']);
    expect((await nodesOf(runId)).notify.output).toEqual({ to: 'a@example.com', orderId: 'A1', subject: 'Order received' });
    expect((await Run.findById(runId).lean()).status).toBe('success');
  });
});

describe('job handler: safe to run twice', () => {
  it('handling every job again executes nothing again, adds no job and changes no finishedAt', async () => {
    const queue = fakeQueue();
    const counting = countingSetup();
    const handle = createJobHandler({ queue, registry: counting.registry, triggers: counting.triggers, services: noSleep() });
    const runId = await setupQueuedRun(fixture('workflow-5-failure-isolation.json'), { orderId: 'A1' }, queue);
    await drain(handle, queue);

    const callsBefore = [...counting.calls];
    const jobsBefore = queue.all.length;
    const nodesBefore = await nodesOf(runId);
    const runBefore = await Run.findById(runId).lean();

    for (const job of [...queue.all]) await handle(job);

    expect(callsBefore).toHaveLength(5);
    expect(counting.calls).toEqual(callsBefore);
    expect(queue.all).toHaveLength(jobsBefore);
    expect(queue.waiting).toHaveLength(0);
    const nodesAfter = await nodesOf(runId);
    for (const id of Object.keys(nodesBefore)) {
      expect(nodesAfter[id].finishedAt).toEqual(nodesBefore[id].finishedAt);
    }
    expect((await Run.findById(runId).lean()).finishedAt).toEqual(runBefore.finishedAt);
  });

  it('two last nodes finishing at the same time write the run status exactly once', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, services: noSleep() });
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
    const handle = createJobHandler({ queue, registry: counting.registry, triggers: counting.triggers, services: noSleep() });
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
    const handle = createJobHandler({ queue, services: noSleep() });
    const runId = await setupQueuedRun(fixture('workflow-4-branching.json'), { city: 'Delhi', temperature: 40 }, queue);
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
    const handle = createJobHandler({ queue, services: noSleep() });
    const runId = await setupQueuedRun(fixture('workflow-4-branching.json'), { city: 'Delhi', temperature: 40 }, queue);
    vi.spyOn(NodeRun, 'updateOne').mockRejectedValueOnce(new Error('db down'));

    await expect(handle(queue.waiting.shift())).rejects.toThrow('db down');

    expect((await nodesOf(runId)).start.state).toBe('pending');
    expect((await Run.findById(runId).lean()).status).toBe('running');
  });

  it('stopped right after a claim: the same job handled again adds the lost job and the run finishes', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, services: noSleep() });
    const broken = brokenQueue();
    const brokenHandle = createJobHandler({ queue: broken, services: noSleep() });
    const runId = await setupQueuedRun(fixture('workflow-4-branching.json'), { city: 'Delhi', temperature: 40 }, queue);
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

  it('throws a clear error when the run does not exist', async () => {
    const handle = createJobHandler({ queue: fakeQueue(), services: noSleep() });
    const runId = String(newId());

    await expect(handle({ data: { runId, nodeId: 'start' }, attemptsMade: 0 })).rejects.toThrow(`run ${runId} not found`);
  });

  it('throws a clear error when the node is not in the run snapshot', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, services: noSleep() });
    const runId = await setupQueuedRun(twoLeaves, null, queue);

    await expect(handle({ data: { runId: String(runId), nodeId: 'ghost' }, attemptsMade: 0 })).rejects.toThrow(
      `run ${runId}: node "ghost" is not in the run's snapshot`,
    );
  });

  it('throws a clear error when a NodeRun is missing, before changing anything', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, services: noSleep() });
    const runId = await setupQueuedRun(twoLeaves, null, queue);
    await NodeRun.deleteOne({ runId, nodeId: 'b' });

    await expect(handle(queue.waiting.shift())).rejects.toThrow(`run ${runId}: NodeRun for node "b" is missing`);
    expect((await nodesOf(runId)).start.state).toBe('pending');
  });
});

describe('job handler: walking through skipped nodes', () => {
  it('a skipped node makes its own children skipped too', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, services: noSleep() });
    const runId = await setupQueuedRun(skipChain, { go: true }, queue);

    await drain(handle, queue);

    expect(await statesOf(runId)).toEqual({ start: 'success', cond: 'success', a: 'success', b: 'skipped', c: 'skipped' });
    expect(queue.all.map((job) => job.data.nodeId)).toEqual(['start', 'cond', 'a']);
    expect((await Run.findById(runId).lean()).status).toBe('success');
  });

  it('finishes the walk when another worker skipped a node and crashed before its children', async () => {
    const queue = fakeQueue();
    const handle = createJobHandler({ queue, services: noSleep() });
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
