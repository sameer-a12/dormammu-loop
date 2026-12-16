import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import { createApp } from '../server/app.js';
import { Workflow } from '../server/models/workflow.js';
import { Run } from '../server/models/run.js';
import { NodeRun } from '../server/models/nodeRun.js';
import { schedulerIdFor, TICK_JOB_NAME } from '../server/queue.js';
import { buildGraph } from '../shared/graph.js';
import { topologicalSort } from '../shared/topologicalSort.js';
import { useMemoryMongo } from './helpers/memoryMongo.js';
import { useRedis } from './helpers/redis.js';
import { useTestWorker, waitForRun as waitForRunInDb } from './helpers/runs.js';
import { testServices, loadFixture, useMockApi } from './helpers/fixtures.js';

useMemoryMongo();
const mock = useMockApi();
const redis = useRedis();
const worker = useTestWorker(redis, { services: testServices() });

let app = null;
beforeAll(() => {
  if (worker.queue) app = createApp({ queue: worker.queue, triggerQueue: worker.triggerQueue });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const fixture = (name) => loadFixture(name, { mockUrl: mock.url });
const unknownId = () => String(new mongoose.Types.ObjectId());

const noRetries = (workflow) => ({
  ...workflow,
  nodes: workflow.nodes.map((node) => ({ ...node, config: { ...node.config, retries: 0 } })),
});

async function saveBranching(workflow = fixture('workflow-4-branching.json')) {
  const res = await request(app).post('/api/workflows').send(workflow);
  expect(res.status).toBe(201);
  return res.body.id;
}

async function waitForRun(runId) {
  await waitForRunInDb(runId);
  const res = await request(app).get(`/api/runs/${runId}`);
  expect(res.status).toBe(200);
  return res.body;
}

function expectApiShape(item) {
  expect(typeof item.id).toBe('string');
  expect(item).not.toHaveProperty('_id');
  expect(item).not.toHaveProperty('__v');
}

describe('workflows API', () => {
  it('POST saves a workflow: 201 with id, no _id or __v', async () => {
    const res = await request(app).post('/api/workflows').send(fixture('workflow-4-branching.json'));
    expect(res.status).toBe(201);
    expectApiShape(res.body);
    expect(res.body.name).toBe('Branching with Skipped State');
    expect(res.body.nodes).toHaveLength(5);
  });

  it('POST workflow 7 (cycle): 400 with the cycle in details', async () => {
    const res = await request(app).post('/api/workflows').send(fixture('workflow-7-cycle-rejection.json'));
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('BAD_REQUEST');
    expect(res.body.error.message).toBe('invalid workflow');
    expect(res.body.error.details).toContainEqual(expect.stringMatching(/contains a cycle/));
    expect(await Workflow.countDocuments()).toBe(0);
  });

  it('POST malformed JSON: 400 INVALID_JSON', async () => {
    const res = await request(app)
      .post('/api/workflows')
      .set('Content-Type', 'application/json')
      .send('{"name": "x",');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: { code: 'INVALID_JSON', message: 'request body is not valid JSON' } });
  });

  it('POST a body over 2 MB: 413 PAYLOAD_TOO_LARGE', async () => {
    const res = await request(app)
      .post('/api/workflows')
      .send({ name: 'big', description: 'x'.repeat(2 * 1024 * 1024 + 10) });
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('POST a body that is not JSON: 400', async () => {
    const res = await request(app).post('/api/workflows').set('Content-Type', 'text/plain').send('hello');
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('request body must be a JSON object');
  });

  it('GET list: every item has id, nodeCount, and no graph', async () => {
    await saveBranching();
    await request(app).post('/api/workflows').send(fixture('workflow-2-parallel-diamond.json'));

    const res = await request(app).get('/api/workflows');
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(2);
    for (const item of res.body) {
      expectApiShape(item);
      expect(typeof item.nodeCount).toBe('number');
      expect(item).not.toHaveProperty('nodes');
    }
  });

  it('GET one and PUT an update: 200', async () => {
    const id = await saveBranching();

    const one = await request(app).get(`/api/workflows/${id}`);
    expect(one.status).toBe(200);
    expect(one.body.id).toBe(id);
    expect(one.body.edges).toEqual(fixture('workflow-4-branching.json').edges);

    const updated = await request(app)
      .put(`/api/workflows/${id}`)
      .send({ ...fixture('workflow-4-branching.json'), name: 'Renamed' });
    expect(updated.status).toBe(200);
    expectApiShape(updated.body);
    expect(updated.body.name).toBe('Renamed');
  });

  it('PUT that adds a cycle: 400, stored workflow unchanged', async () => {
    const id = await saveBranching();
    const cyclic = fixture('workflow-4-branching.json');
    cyclic.edges.push({ source: 'alert', target: 'start' });

    const res = await request(app).put(`/api/workflows/${id}`).send(cyclic);
    expect(res.status).toBe(400);
    expect((await Workflow.findById(id).lean()).edges).toHaveLength(4);
  });

  it.each(['abc', 'aaaaaaaaaaaa'])('bad id "%s": 404 NOT_FOUND', async (id) => {
    const res = await request(app).get(`/api/workflows/${id}`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { code: 'NOT_FOUND', message: 'workflow not found' } });
  });

  it('unknown id: 404 on GET, PUT, run start and run history', async () => {
    const id = unknownId();
    expect((await request(app).get(`/api/workflows/${id}`)).status).toBe(404);
    expect((await request(app).put(`/api/workflows/${id}`).send(fixture('workflow-4-branching.json'))).status).toBe(404);
    expect((await request(app).post(`/api/workflows/${id}/runs`).send({})).status).toBe(404);
    expect((await request(app).get(`/api/workflows/${id}/runs`)).status).toBe(404);
  });
});

describe('node positions', () => {
  const POSITION_ERROR = 'nodes[0]: "position" must be an object with finite numbers "x" and "y"';
  const withPositions = (workflow) => ({
    ...workflow,
    nodes: workflow.nodes.map((node, i) => ({ ...node, position: { x: i * 200, y: 40.5 } })),
  });
  const positionsOf = (nodes) => Object.fromEntries(nodes.map((node) => [node.id, node.position]));

  it('POST saves positions, GET returns them, PUT changes them', async () => {
    const workflow = withPositions(fixture('workflow-4-branching.json'));
    const created = await request(app).post('/api/workflows').send(workflow);
    expect(created.status).toBe(201);
    expect(positionsOf(created.body.nodes)).toEqual(positionsOf(workflow.nodes));

    const one = await request(app).get(`/api/workflows/${created.body.id}`);
    expect(positionsOf(one.body.nodes)).toEqual(positionsOf(workflow.nodes));

    const moved = structuredClone(workflow);
    moved.nodes[1].position = { x: -75, y: 999.25 };
    const updated = await request(app).put(`/api/workflows/${created.body.id}`).send(moved);
    expect(updated.status).toBe(200);
    expect(positionsOf(updated.body.nodes)).toEqual(positionsOf(moved.nodes));
    expect(positionsOf((await Workflow.findById(created.body.id).lean()).nodes)).toEqual(positionsOf(moved.nodes));
  });

  it('a node without a position is stored and returned with no position key', async () => {
    const id = await saveBranching();
    const raw = await Workflow.findById(id).lean();
    for (const node of raw.nodes) expect(node).not.toHaveProperty('position');

    const one = await request(app).get(`/api/workflows/${id}`);
    for (const node of one.body.nodes) expect(node).not.toHaveProperty('position');
  });

  it("a run's snapshot keeps the positions", async () => {
    const workflow = withPositions(fixture('workflow-4-branching.json'));
    const id = await saveBranching(workflow);

    const start = await request(app).post(`/api/workflows/${id}/runs`).send({ input: { city: 'Delhi' } });
    expect(start.status).toBe(202);
    const { run } = await waitForRun(start.body.runId);
    expect(positionsOf(run.snapshot.nodes)).toEqual(positionsOf(workflow.nodes));
  });

  it.each([
    ['a string', 'a'],
    ['null', null],
    ['an array', [1, 2]],
    ['no y', { x: 1 }],
    ['a string x', { x: '1', y: 2 }],
  ])('a position that is %s: 400 with the problem in details, nothing saved', async (_label, position) => {
    const workflow = fixture('workflow-4-branching.json');
    workflow.nodes[0] = { ...workflow.nodes[0], position };

    const res = await request(app).post('/api/workflows').send(workflow);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ code: 'BAD_REQUEST', message: 'invalid workflow' });
    expect(res.body.error.details).toContain(POSITION_ERROR);
    expect(await Workflow.countDocuments()).toBe(0);
  });

  it('a position of 1e400 (Infinity once the JSON is parsed): 400, nothing saved', async () => {
    const workflow = fixture('workflow-4-branching.json');
    workflow.nodes[0] = { ...workflow.nodes[0], position: { x: 123456789, y: 0 } };
    const body = JSON.stringify(workflow).replace('123456789', '1e400');

    const res = await request(app).post('/api/workflows').set('Content-Type', 'application/json').send(body);
    expect(res.status).toBe(400);
    expect(res.body.error.details).toContain(POSITION_ERROR);
    expect(res.body.error.details).toContain('graph.nodes[0].position.x: Infinity is not allowed');
    expect(await Workflow.countDocuments()).toBe(0);
  });
});

describe('runs API', () => {
  it('POST a run: 202 with runId and Location, then it finishes with every node final', async () => {
    const id = await saveBranching();

    const start = await request(app).post(`/api/workflows/${id}/runs`).send({ input: { city: 'Delhi' } });
    expect(start.status).toBe(202);
    expect(start.body).toEqual({ runId: expect.any(String), status: 'running' });
    expect(start.headers.location).toBe(`/api/runs/${start.body.runId}`);

    const { run, nodeRuns } = await waitForRun(start.body.runId);
    expectApiShape(run);
    expect(run).toMatchObject({ id: start.body.runId, status: 'success', error: null, input: { city: 'Delhi' } });

    const expectedOrder = topologicalSort(buildGraph(fixture('workflow-4-branching.json')));
    expect(nodeRuns.map((n) => n.nodeId)).toEqual(expectedOrder);
    for (const nodeRun of nodeRuns) {
      expectApiShape(nodeRun);
      expect(['success', 'skipped']).toContain(nodeRun.state);
      expect(new Date(run.finishedAt).getTime()).toBeGreaterThanOrEqual(new Date(nodeRun.finishedAt).getTime());
    }
    expect(nodeRuns.find((n) => n.nodeId === 'normalLog').state).toBe('skipped');
  });

  it('POST a run with no body: 202, input stored as null (the run fails at once: no city for the query)', async () => {
    const id = await saveBranching(noRetries(fixture('workflow-4-branching.json')));
    const start = await request(app).post(`/api/workflows/${id}/runs`);
    expect(start.status).toBe(202);
    const { run } = await waitForRun(start.body.runId);
    expect(run.input).toBeNull();
  });

  it('POST a run with a "$" key in the input: 400 with the problem in details', async () => {
    const id = await saveBranching();
    const res = await request(app).post(`/api/workflows/${id}/runs`).send({ input: { $set: 1 } });
    expect(res.status).toBe(400);
    expect(res.body.error).toEqual({
      code: 'BAD_REQUEST',
      message: 'invalid run input',
      details: ['input: key "$set" must not start with "$"'],
    });
    expect(await Run.countDocuments()).toBe(0);
  });

  it('POST a run with an array body: 400', async () => {
    const id = await saveBranching();
    const res = await request(app).post(`/api/workflows/${id}/runs`).send([1, 2]);
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('request body must be a JSON object');
  });

  it('GET run history: each run has id and only the small fields', async () => {
    const id = await saveBranching(noRetries(fixture('workflow-4-branching.json')));
    const first = await request(app).post(`/api/workflows/${id}/runs`).send({ input: { city: 'Delhi' } });
    const second = await request(app).post(`/api/workflows/${id}/runs`).send({ input: { city: 'Oslo' } });
    await waitForRun(first.body.runId);
    await waitForRun(second.body.runId);

    const res = await request(app).get(`/api/workflows/${id}/runs`);
    expect(res.status).toBe(200);
    expect(res.body.map((r) => r.id).sort()).toEqual([first.body.runId, second.body.runId].sort());
    for (const item of res.body) {
      expectApiShape(item);
      expect(Object.keys(item).sort()).toEqual([
        'createdAt',
        'error',
        'finishedAt',
        'id',
        'startedAt',
        'status',
        'trigger',
      ]);
      expect(item.trigger).toBe('manual');
    }
  });

  it('POST a run ("run now"): the run is saved as trigger "manual" with no triggerKey', async () => {
    const id = await saveBranching();
    const res = await request(app).post(`/api/workflows/${id}/runs`).send({ input: { city: 'Delhi' } });
    expect(res.status).toBe(202);
    await waitForRun(res.body.runId);

    const detail = await request(app).get(`/api/runs/${res.body.runId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.run.trigger).toBe('manual');
    expect(Object.hasOwn(detail.body.run, 'triggerKey')).toBe(false);
  });

  it.each(['abc', 'unknown'])('GET a %s run id: 404', async (kind) => {
    const id = kind === 'abc' ? 'abc' : unknownId();
    const res = await request(app).get(`/api/runs/${id}`);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { code: 'NOT_FOUND', message: 'run not found' } });
  });
});

describe('errors', () => {
  it('unknown route: 404 ROUTE_NOT_FOUND', async () => {
    const res = await request(app).get('/api/nope');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { code: 'ROUTE_NOT_FOUND', message: 'route not found' } });
  });

  it('unexpected error: 500 with a generic message, logged as name and message with credentials hidden', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(Workflow, 'aggregate').mockRejectedValue(new Error('connect to mongodb://u:secret@x failed: boom'));

    const res = await request(app).get('/api/workflows');
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'internal server error' } });
    expect(JSON.stringify(res.body)).not.toMatch(/boom|secret|at /);

    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]).toEqual(['Error: connect to mongodb://***@x failed: boom']);
  });

  it('createApp without a queue throws', () => {
    expect(() => createApp()).toThrow(new TypeError('createApp needs a queue'));
  });

  it('createApp without a trigger queue throws', () => {
    expect(() => createApp({ queue: worker.queue })).toThrow(new TypeError('createApp needs a trigger queue'));
  });

  it('queueing the run fails: 503 SERVICE_UNAVAILABLE, run stored failed, cause logged once with the password hidden', async () => {
    const id = await saveBranching();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken = { add: vi.fn().mockRejectedValue(new Error('connect to redis://u:secret@x failed')) };

    const res = await request(createApp({ queue: broken, triggerQueue: worker.triggerQueue }))
      .post(`/api/workflows/${id}/runs`)
      .send({ input: { temperature: 40 } });

    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      error: { code: 'SERVICE_UNAVAILABLE', message: 'could not queue the run, try again later' },
    });
    expect(JSON.stringify(res.body)).not.toMatch(/secret|redis:/);
    expect(log.mock.calls).toEqual([['Error: connect to redis://***@x failed']]);
    expect(await Run.findOne().lean()).toMatchObject({ status: 'failed' });
  });

  it('a trigger claim that matches nothing: 500 INTERNAL_ERROR, logged, run stored failed', async () => {
    const id = await saveBranching();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const queue = { add: vi.fn() };
    vi.spyOn(NodeRun, 'updateOne').mockResolvedValueOnce({ matchedCount: 0, modifiedCount: 0 });

    const res = await request(createApp({ queue, triggerQueue: worker.triggerQueue }))
      .post(`/api/workflows/${id}/runs`)
      .send({ input: { temperature: 40 } });

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'internal server error' } });
    const stored = await Run.findOne().lean();
    expect(stored.status).toBe('failed');
    expect(log.mock.calls).toEqual([[`Error: run ${stored._id}: the trigger node "start" could not be claimed`]]);
    expect(queue.add).not.toHaveBeenCalled();
  });
});

describe('cron schedules follow every save', () => {
  const cronWorkflow = (pattern) => ({
    name: 'Every five minutes',
    nodes: [
      { id: 'tick', type: 'cron', config: { pattern } },
      { id: 'shape', type: 'transform', config: { mapping: { at: 'scheduledAt' } } },
    ],
    edges: [{ source: 'tick', target: 'shape' }],
  });
  const manualWorkflow = () => ({ ...cronWorkflow('* * * * *'), nodes: [{ id: 'tick', type: 'manual' }], edges: [] });
  const scheduler = (id) => worker.triggerQueue.getJobScheduler(schedulerIdFor(id));

  it('POST a cron workflow creates its scheduler', async () => {
    const res = await request(app).post('/api/workflows').send(cronWorkflow('*/5 * * * *'));
    expect(res.status).toBe(201);
    expect(await scheduler(res.body.id)).toMatchObject({ pattern: '*/5 * * * *', name: TICK_JOB_NAME });
  });

  it('PUT with the same pattern leaves the scheduler alone; PUT to manual removes it', async () => {
    const created = await request(app).post('/api/workflows').send(cronWorkflow('*/5 * * * *'));
    const id = created.body.id;
    const before = await scheduler(id);

    const same = await request(app).put(`/api/workflows/${id}`).send(cronWorkflow('*/5 * * * *'));
    expect(same.status).toBe(200);
    expect((await scheduler(id)).next).toBe(before.next);

    const manual = await request(app).put(`/api/workflows/${id}`).send(manualWorkflow());
    expect(manual.status).toBe(200);
    expect(await scheduler(id)).toBeUndefined();
  });

  it('PUT with a new pattern replaces it', async () => {
    const created = await request(app).post('/api/workflows').send(cronWorkflow('*/5 * * * *'));
    const res = await request(app).put(`/api/workflows/${created.body.id}`).send(cronWorkflow('0 9 * * 1'));
    expect(res.status).toBe(200);
    expect((await scheduler(created.body.id)).pattern).toBe('0 9 * * 1');
  });

  it('a sync failure after POST: 503 with the id and the PUT to retry; the workflow is saved, and that PUT creates the scheduler', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const brokenTriggers = {
      getJobScheduler: vi.fn().mockRejectedValue(new Error('connect to redis://u:secret@x failed')),
    };
    const body = cronWorkflow('*/5 * * * *');

    const res = await request(createApp({ queue: worker.queue, triggerQueue: brokenTriggers }))
      .post('/api/workflows')
      .send(body);

    expect(res.status).toBe(503);
    const [, id] = res.body.error.message.match(/^workflow ([0-9a-f]{24}) was saved/);
    expect(res.body).toEqual({
      error: {
        code: 'SERVICE_UNAVAILABLE',
        message: `workflow ${id} was saved, but its schedule could not be updated: update it again with PUT /api/workflows/${id}, or restart the server`,
      },
    });
    expect(JSON.stringify(res.body)).not.toMatch(/secret|redis:/);
    expect(log.mock.calls).toEqual([['Error: connect to redis://***@x failed']]);
    expect(await Workflow.countDocuments()).toBe(1);
    expect(await scheduler(id)).toBeUndefined();

    const retry = await request(app).put(`/api/workflows/${id}`).send(body);
    expect(retry.status).toBe(200);
    expect(await scheduler(id)).toMatchObject({ pattern: '*/5 * * * *' });
    expect(await Workflow.countDocuments()).toBe(1);
  });
});
