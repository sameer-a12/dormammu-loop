import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import mongoose from 'mongoose';
import { Workflow } from '../server/models/workflow.js';
import { Run } from '../server/models/run.js';
import { NodeRun } from '../server/models/nodeRun.js';
import { createWorkflow } from '../server/services/workflowService.js';
import { startRun, listRuns, getRun } from '../server/services/runService.js';
import { BadRequestError, NotFoundError, ServiceUnavailableError } from '../server/errors.js';
import { jobIdFor } from '../server/queue.js';
import { buildGraph } from '../shared/graph.js';
import { topologicalSort } from '../shared/topologicalSort.js';
import { useMemoryMongo } from './helpers/memoryMongo.js';
import { useRedis } from './helpers/redis.js';
import { useTestWorker, waitForRun } from './helpers/runs.js';

useMemoryMongo();
const redis = useRedis();
const worker = useTestWorker(redis);

afterEach(() => {
  vi.restoreAllMocks();
});

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const idleQueue = () => ({ add: vi.fn() });
const brokenQueue = (message = 'Redis is down') => ({ add: vi.fn().mockRejectedValue(new Error(message)) });

const noRetries = (workflow) => ({
  ...workflow,
  nodes: workflow.nodes.map((node) => ({ ...node, config: { ...node.config, retries: 0 } })),
});

const shortDelays = (workflow) => ({
  ...workflow,
  nodes: workflow.nodes.map((node) => (node.type === 'delay' ? { ...node, config: { ...node.config, ms: 1 } } : node)),
});

async function saveFixture(name, change = (workflow) => workflow) {
  const workflow = await createWorkflow(change(fixture(name)));
  return String(workflow._id);
}

async function runToEnd(workflowId, input) {
  const { run } = await startRun(workflowId, input, { queue: worker.queue });
  const stored = await waitForRun(run._id);
  const nodeRuns = await NodeRun.find({ runId: run._id }).lean();
  const byId = Object.fromEntries(nodeRuns.map((n) => [n.nodeId, n]));
  return { run, stored, nodeRuns, byId };
}

// The checks the user asked for: every node has a final document, and the run
// finished after every node did.
function expectFinished({ stored, nodeRuns }, nodeCount) {
  expect(nodeRuns).toHaveLength(nodeCount);
  for (const nodeRun of nodeRuns) {
    expect(['success', 'failed', 'skipped']).toContain(nodeRun.state);
    expect(nodeRun.finishedAt).toBeInstanceOf(Date);
    expect(stored.finishedAt.getTime()).toBeGreaterThanOrEqual(nodeRun.finishedAt.getTime());
  }
}

describe('startRun: finished runs in MongoDB', () => {
  it('returns the new run right away with status "running", with the trigger claimed and queued', async () => {
    const id = await saveFixture('workflow-4-branching.json');
    const { run } = await startRun(id, { city: 'Pune', temperature: 40 }, { queue: worker.queue });
    expect(run).toMatchObject({ status: 'running', input: { city: 'Pune', temperature: 40 }, finishedAt: null });
    expect(String(run.workflowId)).toBe(id);
    expect(run.snapshot.nodes).toHaveLength(5);

    const trigger = await NodeRun.findOne({ runId: run._id, nodeId: 'start' }).lean();
    expect(trigger.queuedAt).toBeInstanceOf(Date);
    const job = await worker.queue.getJob(jobIdFor(run._id, 'start'));
    expect(job.data).toEqual({ runId: String(run._id), nodeId: 'start' });

    await waitForRun(run._id);
  });

  it('adds exactly one job: the trigger', async () => {
    const id = await saveFixture('workflow-4-branching.json');
    const queue = idleQueue();
    const { run } = await startRun(id, { temperature: 40 }, { queue });

    expect(queue.add).toHaveBeenCalledTimes(1);
    expect(queue.add.mock.calls[0][1]).toEqual({ runId: String(run._id), nodeId: 'start' });
    const unclaimed = await NodeRun.countDocuments({ runId: run._id, nodeId: { $ne: 'start' }, queuedAt: null });
    expect(unclaimed).toBe(4);
  });

  it.each([
    { temperature: 40, ran: 'alert', skipped: 'normalLog', branch: 'true' },
    { temperature: 20, ran: 'normalLog', skipped: 'alert', branch: 'false' },
  ])('workflow 4 at $temperature: "$skipped" is skipped, run is success', async ({ temperature, ran, skipped, branch }) => {
    const id = await saveFixture('workflow-4-branching.json');
    const result = await runToEnd(id, { city: 'Pune', temperature });

    expect(result.stored).toMatchObject({ status: 'success', error: null });
    expectFinished(result, 5);
    expect(result.byId.isHot).toMatchObject({ state: 'success', branch });
    expect(result.byId[ran].state).toBe('success');
    expect(result.byId[skipped]).toMatchObject({ state: 'skipped', startedAt: null });
  });

  it('workflow 5: run is failed, run.error stays null, the independent branch succeeds', async () => {
    const id = await saveFixture('workflow-5-failure-isolation.json');
    const result = await runToEnd(id, { orderId: 'A-100' });

    expect(result.stored).toMatchObject({ status: 'failed', error: null });
    expectFinished(result, 5);
    expect(result.byId.flaky.state).toBe('failed');
    expect(result.byId.flaky.error.message).toMatch(/planned failure/);
    expect(result.byId.clean.state).toBe('success');
    expect(result.byId.merge.output).toEqual({
      outputs: { clean: { orderId: 'A-100', checked: true } },
      failed: ['flaky'],
      skipped: [],
    });
  });

  it('workflow 1 (with its Delay shortened to 1 ms): every node succeeds', async () => {
    const id = await saveFixture('workflow-1-linear-basics.json', shortDelays);
    const result = await runToEnd(id, { orderId: 'A-100', customer: { email: 'asha@example.com' }, amount: 499 });

    expect(result.stored.status).toBe('success');
    expectFinished(result, 5);
    expect(result.nodeRuns.every((n) => n.state === 'success')).toBe(true);
  });

  it('no input: run.input and the trigger input are null', async () => {
    const id = await saveFixture('workflow-2-parallel-diamond.json', noRetries);
    const result = await runToEnd(id, undefined);
    expect(result.stored.input).toBeNull();
    expect(result.byId.start.input).toBeNull();
  });
});

describe('startRun: rejected before anything is written', () => {
  it('rejects run input that is not plain JSON, or too large', async () => {
    const id = await saveFixture('workflow-4-branching.json');
    const queue = idleQueue();

    const dated = await startRun(id, { when: new Date(0) }, { queue }).catch((e) => e);
    expect(dated).toBeInstanceOf(BadRequestError);
    expect(dated.details).toEqual(['input.when: a Date is not allowed']);

    const huge = await startRun(id, { data: 'x'.repeat(1024 * 1024) }, { queue }).catch((e) => e);
    expect(huge).toBeInstanceOf(BadRequestError);
    expect(huge.details[0]).toMatch(/^input: too large/);

    expect(await Run.countDocuments()).toBe(0);
    expect(await NodeRun.countDocuments()).toBe(0);
    expect(queue.add).not.toHaveBeenCalled();
  });

  it.each(['abc', 'aaaaaaaaaaaa', String(new mongoose.Types.ObjectId())])(
    'gives NotFoundError for workflow id "%s"',
    async (id) => {
      const queue = idleQueue();
      await expect(startRun(id, {}, { queue })).rejects.toBeInstanceOf(NotFoundError);
      expect(queue.add).not.toHaveBeenCalled();
    },
  );

  it('checks the stored graph again: a cycle written past the service is rejected', async () => {
    // insertOne on the raw collection skips the service (and Mongoose).
    const { insertedId } = await Workflow.collection.insertOne(fixture('workflow-7-cycle-rejection.json'));
    const queue = idleQueue();

    const err = await startRun(String(insertedId), {}, { queue }).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestError);
    expect(err.message).toBe('workflow is no longer valid');
    expect(err.details).toContainEqual(expect.stringMatching(/contains a cycle/));
    expect(await Run.countDocuments()).toBe(0);
    expect(queue.add).not.toHaveBeenCalled();
  });
});

describe('startRun: queueing the trigger fails', () => {
  it('marks the run failed with the cause and throws ServiceUnavailableError; the trigger stays claimed', async () => {
    const id = await saveFixture('workflow-4-branching.json');

    const err = await startRun(id, { temperature: 40 }, { queue: brokenQueue() }).catch((e) => e);

    expect(err).toBeInstanceOf(ServiceUnavailableError);
    expect(err.message).toBe('could not queue the run, try again later');
    expect(err.cause.message).toBe('Redis is down');
    const stored = await Run.findOne().lean();
    expect(stored).toMatchObject({ status: 'failed', error: { name: 'Error', message: 'Redis is down' } });
    expect(stored.finishedAt).toBeInstanceOf(Date);
    const trigger = await NodeRun.findOne({ runId: stored._id, nodeId: 'start' }).lean();
    expect(trigger).toMatchObject({ state: 'pending', queuedAt: expect.any(Date) });
  });

  it('does not overwrite a run that is no longer "running"', async () => {
    const id = await saveFixture('workflow-4-branching.json');
    const queue = {
      add: vi.fn(async () => {
        await Run.updateOne({}, { $set: { status: 'success' } });
        throw new Error('Redis is down');
      }),
    };

    await expect(startRun(id, { temperature: 40 }, { queue })).rejects.toBeInstanceOf(ServiceUnavailableError);
    expect(await Run.findOne().lean()).toMatchObject({ status: 'success', error: null });
  });

  it('if marking the run failed throws too: still ServiceUnavailableError, the mark failure is logged once', async () => {
    const id = await saveFixture('workflow-4-branching.json');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(Run, 'updateOne').mockRejectedValue(new Error('write to mongodb://u:secret@x failed'));

    const err = await startRun(id, { temperature: 40 }, { queue: brokenQueue() }).catch((e) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableError);

    vi.restoreAllMocks();
    const stored = await Run.findOne().lean();
    expect(stored).toMatchObject({ status: 'running', error: null, finishedAt: null });
    expect(log.mock.calls).toEqual([
      [`run ${stored._id}: could not mark the run failed: Error: write to mongodb://***@x failed`],
    ]);
  });

  it('a trigger claim that matches nothing marks the run failed and throws (no 202 for a run that never starts)', async () => {
    const id = await saveFixture('workflow-4-branching.json');
    const queue = idleQueue();
    vi.spyOn(NodeRun, 'updateOne').mockResolvedValueOnce({ matchedCount: 0, modifiedCount: 0 });

    const err = await startRun(id, { temperature: 40 }, { queue }).catch((e) => e);

    const stored = await Run.findOne().lean();
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ServiceUnavailableError);
    expect(err.message).toBe(`run ${stored._id}: the trigger node "start" could not be claimed`);
    expect(stored).toMatchObject({ status: 'failed', error: { name: 'Error', message: err.message } });
    expect(queue.add).not.toHaveBeenCalled();
  });
});

describe('listRuns', () => {
  it('returns the newest 50 runs of that workflow, small fields only', async () => {
    const id = await saveFixture('workflow-4-branching.json');
    const otherId = await saveFixture('workflow-2-parallel-diamond.json');
    const base = Date.UTC(2026, 0, 1);
    const fakeRun = (workflowId, i) => ({
      workflowId: new mongoose.Types.ObjectId(workflowId),
      snapshot: { nodes: [], edges: [] },
      status: 'success',
      input: null,
      error: null,
      startedAt: new Date(base + i * 1000),
      finishedAt: new Date(base + i * 1000 + 500),
      createdAt: new Date(base + i * 1000),
      updatedAt: new Date(base + i * 1000 + 500),
    });
    // Raw inserts with explicit, distinct createdAt values, so the order is certain.
    await Run.collection.insertMany(Array.from({ length: 55 }, (_, i) => fakeRun(id, i)));
    await Run.collection.insertOne(fakeRun(otherId, 999));

    const runs = await listRuns(id);
    expect(runs).toHaveLength(50);
    expect(runs[0].createdAt).toEqual(new Date(base + 54 * 1000));
    expect(runs.at(-1).createdAt).toEqual(new Date(base + 5 * 1000));
    expect(Object.keys(runs[0]).sort()).toEqual(['_id', 'createdAt', 'error', 'finishedAt', 'startedAt', 'status']);
  });

  it('gives NotFoundError for an unknown or bad workflow id', async () => {
    await expect(listRuns(String(new mongoose.Types.ObjectId()))).rejects.toBeInstanceOf(NotFoundError);
    await expect(listRuns('abc')).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('getRun', () => {
  it('returns the run and its node runs in topological order', async () => {
    const id = await saveFixture('workflow-2-parallel-diamond.json');
    const { run } = await startRun(id, { product: 'keyboard' }, { queue: worker.queue });
    await waitForRun(run._id);

    const result = await getRun(String(run._id));
    const expectedOrder = topologicalSort(buildGraph(fixture('workflow-2-parallel-diamond.json')));
    expect(result.run.status).toBe('success');
    expect(result.nodeRuns.map((n) => n.nodeId)).toEqual(expectedOrder);
  });

  it('gives NotFoundError for an unknown or bad run id', async () => {
    await expect(getRun(String(new mongoose.Types.ObjectId()))).rejects.toBeInstanceOf(NotFoundError);
    await expect(getRun('abc')).rejects.toBeInstanceOf(NotFoundError);
  });
});
