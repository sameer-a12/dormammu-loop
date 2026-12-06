import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import mongoose from 'mongoose';
import { Workflow } from '../server/models/workflow.js';
import { Run } from '../server/models/run.js';
import { NodeRun } from '../server/models/nodeRun.js';
import { createWorkflow } from '../server/services/workflowService.js';
import { startRun, listRuns, getRun } from '../server/services/runService.js';
import { BadRequestError, NotFoundError } from '../server/errors.js';
import { buildGraph } from '../shared/graph.js';
import { topologicalSort } from '../shared/topologicalSort.js';
import { useMemoryMongo } from './helpers/memoryMongo.js';

useMemoryMongo();

afterEach(() => {
  vi.restoreAllMocks();
});

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const noSleep = { sleep: async () => {} };

async function saveFixture(name) {
  const workflow = await createWorkflow(fixture(name));
  return String(workflow._id);
}

// Starts a run, waits for it to finish, and reads everything back from MongoDB.
async function runToEnd(workflowId, input) {
  const { run, done } = await startRun(workflowId, input, { context: noSleep });
  const finalStatus = await done;
  const stored = await Run.findById(run._id).lean();
  const nodeRuns = await NodeRun.find({ runId: run._id }).lean();
  const byId = Object.fromEntries(nodeRuns.map((n) => [n.nodeId, n]));
  return { run, finalStatus, stored, nodeRuns, byId };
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
  it('returns the new run right away with status "running"', async () => {
    const id = await saveFixture('workflow-4-branching.json');
    const { run, done } = await startRun(id, { city: 'Pune', temperature: 40 });
    expect(run).toMatchObject({ status: 'running', input: { city: 'Pune', temperature: 40 }, finishedAt: null });
    expect(String(run.workflowId)).toBe(id);
    expect(run.snapshot.nodes).toHaveLength(5);
    await done;
  });

  it.each([
    { temperature: 40, ran: 'alert', skipped: 'normalLog', branch: 'true' },
    { temperature: 20, ran: 'normalLog', skipped: 'alert', branch: 'false' },
  ])('workflow 4 at $temperature: "$skipped" is skipped, run is success', async ({ temperature, ran, skipped, branch }) => {
    const id = await saveFixture('workflow-4-branching.json');
    const result = await runToEnd(id, { city: 'Pune', temperature });

    expect(result.finalStatus).toBe('success');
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

  it('workflow 1 (with a Delay, fake sleep): every node succeeds', async () => {
    const id = await saveFixture('workflow-1-linear-basics.json');
    const result = await runToEnd(id, { orderId: 'A-100', customer: { email: 'asha@example.com' }, amount: 499 });

    expect(result.stored.status).toBe('success');
    expectFinished(result, 5);
    expect(result.nodeRuns.every((n) => n.state === 'success')).toBe(true);
  });

  it('no input: run.input and the trigger input are null', async () => {
    const id = await saveFixture('workflow-2-parallel-diamond.json');
    const result = await runToEnd(id, undefined);
    expect(result.stored.input).toBeNull();
    expect(result.byId.start.input).toBeNull();
  });
});

describe('startRun: rejected before anything is written', () => {
  it('rejects run input that is not plain JSON, or too large', async () => {
    const id = await saveFixture('workflow-4-branching.json');

    const dated = await startRun(id, { when: new Date(0) }).catch((e) => e);
    expect(dated).toBeInstanceOf(BadRequestError);
    expect(dated.details).toEqual(['input.when: a Date is not allowed']);

    const huge = await startRun(id, { data: 'x'.repeat(1024 * 1024) }).catch((e) => e);
    expect(huge).toBeInstanceOf(BadRequestError);
    expect(huge.details[0]).toMatch(/^input: too large/);

    expect(await Run.countDocuments()).toBe(0);
    expect(await NodeRun.countDocuments()).toBe(0);
  });

  it.each(['abc', 'aaaaaaaaaaaa', String(new mongoose.Types.ObjectId())])(
    'gives NotFoundError for workflow id "%s"',
    async (id) => {
      await expect(startRun(id, {})).rejects.toBeInstanceOf(NotFoundError);
    },
  );

  it('checks the stored graph again: a cycle written past the service is rejected', async () => {
    // insertOne on the raw collection skips the service (and Mongoose).
    const { insertedId } = await Workflow.collection.insertOne(fixture('workflow-7-cycle-rejection.json'));

    const err = await startRun(String(insertedId), {}).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestError);
    expect(err.message).toBe('workflow is no longer valid');
    expect(err.details).toContainEqual(expect.stringMatching(/contains a cycle/));
    expect(await Run.countDocuments()).toBe(0);
  });
});

describe('startRun: engine crash', () => {
  it('a failed node save marks the run failed with the NodeUpdateError (W7)', async () => {
    const id = await saveFixture('workflow-4-branching.json');
    vi.spyOn(NodeRun, 'updateOne').mockRejectedValueOnce(new Error('disk full'));

    const result = await runToEnd(id, { city: 'Pune', temperature: 40 });
    expect(result.finalStatus).toBe('failed');
    expect(result.stored.status).toBe('failed');
    expect(result.stored.error).toEqual({
      name: 'NodeUpdateError',
      message: 'failed to save node "start" (running): disk full',
    });
    expect(result.stored.finishedAt).toBeInstanceOf(Date);
    // The first save failed, so the engine stopped: every node is still pending.
    expect(result.nodeRuns.every((n) => n.state === 'pending')).toBe(true);
  });

  it('if the final run write fails too, done rejects and the run stays "running"', async () => {
    const id = await saveFixture('workflow-4-branching.json');
    vi.spyOn(NodeRun, 'updateOne').mockRejectedValueOnce(new Error('disk full'));
    vi.spyOn(Run, 'updateOne').mockRejectedValue(new Error('database down'));

    const { run, done } = await startRun(id, { temperature: 40 });
    await expect(done).rejects.toThrow('database down');

    vi.restoreAllMocks();
    const stored = await Run.findById(run._id).lean();
    expect(stored).toMatchObject({ status: 'running', finishedAt: null, error: null });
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
    const { run, done } = await startRun(id, { product: 'keyboard' });
    await done;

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
