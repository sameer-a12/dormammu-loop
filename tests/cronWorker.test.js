import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { UnrecoverableError } from 'bullmq';
import { Workflow } from '../server/models/workflow.js';
import { Run } from '../server/models/run.js';
import { NodeRun } from '../server/models/nodeRun.js';
import { createWorkflow } from '../server/services/workflowService.js';
import { syncSchedule } from '../server/services/scheduleService.js';
import { ServiceUnavailableError } from '../server/errors.js';
import { schedulerIdFor } from '../server/queue.js';
import { createTickHandler, createCronWorker } from '../worker/cronWorker.js';
import { useMemoryMongo } from './helpers/memoryMongo.js';
import { useRedis, REDIS_TEST } from './helpers/redis.js';
import { useTestWorker, waitForRun } from './helpers/runs.js';
import { testServices } from './helpers/fixtures.js';

useMemoryMongo();
const redis = useRedis();
const worker = useTestWorker(redis, { services: testServices() });

const PLANNED = Date.UTC(2026, 11, 21, 3, 30);
const cronLines = [];
const cronFailures = [];
let cronWorker = null;

const logger = {
  info: (message) => cronLines.push(`info: ${message}`),
  warn: (message) => cronLines.push(`warn: ${message}`),
  error: (message) => cronLines.push(`error: ${message}`),
};

beforeAll(async () => {
  if (!worker.queue) return;
  cronWorker = createCronWorker({
    triggerQueueName: worker.triggerQueue.name,
    queue: worker.queue,
    ...REDIS_TEST,
    logger,
    onError: (err) => cronFailures.push(err),
    onFailed: (job, err) => cronFailures.push(err),
  });
  await cronWorker.waitUntilReady();
});

afterAll(async () => {
  await cronWorker?.close();
});

afterEach(() => {
  vi.restoreAllMocks();
  cronLines.length = 0;
});

const idleQueue = () => ({ add: vi.fn() });

function cronWorkflow(config) {
  return {
    name: 'Cron test',
    nodes: [
      { id: 'tick', type: 'cron', config },
      { id: 'step', type: 'transform', config: { mapping: { at: 'scheduledAt' } } },
    ],
    edges: [{ source: 'tick', target: 'step' }],
  };
}

async function saveCron(config = { pattern: '0 9 * * 1' }) {
  const workflow = await createWorkflow(cronWorkflow(config));
  return { workflow, workflowId: String(workflow._id) };
}

const tickFor = (workflowId, plannedAt = PLANNED) => ({
  id: `repeat:${schedulerIdFor(workflowId)}:${plannedAt}`,
  data: { workflowId },
  opts: { prevMillis: plannedAt },
});

async function waitForDoc(read, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const doc = await read();
    if (doc) return doc;
    if (Date.now() > deadline) throw new Error(`waitForDoc: nothing found within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('cron Worker, end to end', () => {
  it('a promoted tick starts one cron run with { scheduledAt, payload }; the run succeeds and the next tick moves on', async () => {
    const { workflow, workflowId } = await saveCron({ pattern: '0 9 * * 1', payload: { report: 'weekly' } });
    await syncSchedule(worker.triggerQueue, workflow);
    const before = await worker.triggerQueue.getJobScheduler(schedulerIdFor(workflowId));
    const tickId = `repeat:${before.key}:${before.next}`;

    await (await worker.triggerQueue.getJob(tickId)).promote();
    const started = await waitForDoc(() => Run.findOne({ triggerKey: tickId }).lean());
    const finished = await waitForRun(started._id);

    expect(finished).toMatchObject({
      status: 'success',
      trigger: 'cron',
      triggerKey: tickId,
      input: { scheduledAt: new Date(before.next).toISOString(), payload: { report: 'weekly' } },
    });
    const step = await NodeRun.findOne({ runId: started._id, nodeId: 'step' }).lean();
    expect(step.output).toEqual({ at: new Date(before.next).toISOString() });
    const after = await waitForDoc(async () => {
      const scheduler = await worker.triggerQueue.getJobScheduler(schedulerIdFor(workflowId));
      return scheduler.next > before.next ? scheduler : null;
    });
    expect(after.next).toBeGreaterThan(before.next);
    expect(await Run.countDocuments()).toBe(1);
    expect(cronFailures).toEqual([]);
  });
});

describe('createTickHandler', () => {
  it('no payload in the config: the run input has payload {}', async () => {
    const { workflowId } = await saveCron({ pattern: '0 9 * * 1' });
    const handle = createTickHandler({ queue: idleQueue(), logger });

    const result = await handle(tickFor(workflowId));

    expect(result.created).toBe(true);
    const run = await Run.findById(result.runId).lean();
    expect(run.input).toEqual({ scheduledAt: new Date(PLANNED).toISOString(), payload: {} });
    expect(cronLines).toEqual([`info: cron tick: run ${result.runId} started`]);
  });

  it('uses the payload of the current workflow: a change after the sync needs no resync', async () => {
    const { workflowId } = await saveCron({ pattern: '0 9 * * 1', payload: { v: 1 } });
    await Workflow.updateOne({ _id: workflowId }, { $set: { 'nodes.0.config.payload': { v: 2 } } });
    const handle = createTickHandler({ queue: idleQueue(), logger });

    const { runId } = await handle(tickFor(workflowId));

    expect((await Run.findById(runId).lean()).input.payload).toEqual({ v: 2 });
  });

  it('the same tick twice: one run; the second call returns it with created false', async () => {
    const { workflowId } = await saveCron();
    const queue = idleQueue();
    const handle = createTickHandler({ queue, logger });

    const first = await handle(tickFor(workflowId));
    const second = await handle(tickFor(workflowId));

    expect(first.created).toBe(true);
    expect(second).toEqual({ runId: first.runId, created: false });
    expect(await Run.countDocuments()).toBe(1);
    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(cronLines).toContain(`info: cron tick: run ${first.runId} already started (same tick)`);
  });

  it('5 copies of the same tick at once: one run and one trigger job', async () => {
    const { workflowId } = await saveCron();
    const queue = idleQueue();
    const handle = createTickHandler({ queue, logger });

    const results = await Promise.all(Array.from({ length: 5 }, () => handle(tickFor(workflowId))));

    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(new Set(results.map((r) => r.runId)).size).toBe(1);
    expect(await Run.countDocuments()).toBe(1);
    expect(queue.add).toHaveBeenCalledTimes(1);
  });

  it('different ticks of the same workflow give different runs', async () => {
    const { workflowId } = await saveCron();
    const handle = createTickHandler({ queue: idleQueue(), logger });

    await handle(tickFor(workflowId, PLANNED));
    await handle(tickFor(workflowId, PLANNED + 7 * 24 * 3600 * 1000));

    expect(await Run.countDocuments()).toBe(2);
  });

  it('an old scheduler (the workflow is manual now), a missing workflow, a bad id: ignored with one line, no run', async () => {
    const { workflowId } = await saveCron();
    await Workflow.updateOne({ _id: workflowId }, { $set: { 'nodes.0': { id: 'tick', type: 'manual' } } });
    const missingId = String(new mongoose.Types.ObjectId());
    const queue = idleQueue();
    const handle = createTickHandler({ queue, logger });

    expect(await handle(tickFor(workflowId))).toEqual({ ignored: true });
    expect(await handle(tickFor(missingId))).toEqual({ ignored: true });
    expect(await handle({ id: 'repeat:x:1', data: { workflowId: 'abc' }, opts: { prevMillis: PLANNED } })).toEqual({
      ignored: true,
    });

    expect(await Run.countDocuments()).toBe(0);
    expect(queue.add).not.toHaveBeenCalled();
    expect(cronLines).toEqual([
      `warn: cron tick for workflow ${workflowId}: not a cron workflow any more, ignored`,
      `warn: cron tick for workflow ${missingId}: not a cron workflow any more, ignored`,
      'warn: cron tick for workflow abc: not a cron workflow any more, ignored',
    ]);
  });

  it('a stored workflow that is no longer valid (a cycle written past the API): UnrecoverableError, no run', async () => {
    const { insertedId } = await Workflow.collection.insertOne({
      name: 'Broken cron',
      nodes: [
        { id: 'tick', type: 'cron', config: { pattern: '0 9 * * 1' } },
        { id: 'a', type: 'transform', config: { mapping: { x: 'x' } } },
        { id: 'b', type: 'transform', config: { mapping: { x: 'x' } } },
      ],
      edges: [
        { source: 'tick', target: 'a' },
        { source: 'a', target: 'b' },
        { source: 'b', target: 'a' },
      ],
    });
    const handle = createTickHandler({ queue: idleQueue(), logger });

    const err = await handle(tickFor(String(insertedId))).catch((e) => e);

    expect(err).toBeInstanceOf(UnrecoverableError);
    expect(err.message).toBe(`cron tick for workflow ${insertedId}: workflow is no longer valid`);
    expect(await Run.countDocuments()).toBe(0);
  });

  it('a queue error is rethrown as is (retryable); the run is failed and a retry returns that same run', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { workflowId } = await saveCron();
    const broken = { add: vi.fn().mockRejectedValue(new Error('Redis is down')) };
    const handle = createTickHandler({ queue: broken, logger });

    const err = await handle(tickFor(workflowId)).catch((e) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableError);
    expect(err).not.toBeInstanceOf(UnrecoverableError);

    const retry = await handle(tickFor(workflowId));
    expect(retry.created).toBe(false);
    expect(await Run.findById(retry.runId).lean()).toMatchObject({ status: 'failed', trigger: 'cron' });
    expect(await Run.countDocuments()).toBe(1);
    expect(broken.add).toHaveBeenCalledTimes(1);
  });

  it('a job without a planned time: UnrecoverableError, no run', async () => {
    const { workflowId } = await saveCron();
    const handle = createTickHandler({ queue: idleQueue(), logger });

    const err = await handle({ id: 'not-a-tick', data: { workflowId }, opts: {} }).catch((e) => e);

    expect(err).toBeInstanceOf(UnrecoverableError);
    expect(err.message).toBe('cron tick not-a-tick: no planned time (not a scheduler job)');
    expect(await Run.countDocuments()).toBe(0);
  });

  it('needs a queue; createCronWorker needs both listeners', () => {
    expect(() => createTickHandler()).toThrow(new TypeError('createTickHandler needs a queue'));
    const base = { triggerQueueName: 'unused', queue: idleQueue(), ...REDIS_TEST };
    expect(() => createCronWorker({ ...base, onFailed: () => {} })).toThrow(
      new TypeError('createCronWorker needs an onError listener'),
    );
    expect(() => createCronWorker({ ...base, onError: () => {} })).toThrow(
      new TypeError('createCronWorker needs an onFailed listener'),
    );
  });
});
