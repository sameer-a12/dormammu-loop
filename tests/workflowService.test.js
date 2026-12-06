import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import mongoose from 'mongoose';
import { Workflow } from '../server/models/workflow.js';
import {
  createWorkflow,
  updateWorkflow,
  getWorkflow,
  listWorkflows,
} from '../server/services/workflowService.js';
import { BadRequestError, NotFoundError } from '../server/errors.js';
import { useMemoryMongo } from './helpers/memoryMongo.js';

useMemoryMongo();

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const branching = () => fixture('workflow-4-branching.json');
const small = (name = 'small') => ({
  name,
  nodes: [{ id: 'm', type: 'manual' }, { id: 't', type: 'transform', config: { set: { ok: true } } }],
  edges: [{ source: 'm', target: 't' }],
});

describe('createWorkflow', () => {
  it('saves a valid workflow and returns it', async () => {
    const saved = await createWorkflow({ ...branching(), name: '  Branching  ' });
    expect(saved._id).toBeInstanceOf(mongoose.Types.ObjectId);
    expect(saved.name).toBe('Branching');
    expect(saved.nodes.map((n) => n.id)).toEqual(['start', 'weather', 'isHot', 'alert', 'normalLog']);
    expect(await Workflow.countDocuments()).toBe(1);
  });

  it('stores only name, description, nodes and edges', async () => {
    const saved = await createWorkflow({ ...small(), owner: 'bob', createdAt: '1999-01-01' });
    const found = await Workflow.findById(saved._id).lean();
    expect(found.owner).toBeUndefined();
    expect(found.createdAt.getFullYear()).not.toBe(1999);
  });

  it.each([
    ['a missing name', { name: undefined }, /"name" is required/],
    ['a blank name', { name: '   ' }, /"name" is required/],
    ['a number as name', { name: 42 }, /"name" is required/],
    ['a 101-character name', { name: 'x'.repeat(101) }, /at most 100/],
    ['a number as description', { description: 5 }, /"description" must be a string/],
    ['a 501-character description', { description: 'd'.repeat(501) }, /at most 500/],
  ])('rejects %s with BadRequestError and saves nothing', async (_label, change, message) => {
    const err = await createWorkflow({ ...small(), ...change }).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestError);
    expect(err.message).toMatch(message);
    expect(await Workflow.countDocuments()).toBe(0);
  });

  it.each([null, [], 'text'])('rejects a body that is not an object: %j', async (body) => {
    const err = await createWorkflow(body).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestError);
    expect(err.message).toBe('request body must be a JSON object');
  });

  it('rejects workflow 7 (A -> B -> C -> A) and lists the cycle in details', async () => {
    const err = await createWorkflow(fixture('workflow-7-cycle-rejection.json')).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestError);
    expect(err.message).toBe('invalid workflow');
    expect(err.details).toContainEqual(expect.stringMatching(/contains a cycle/));
    expect(await Workflow.countDocuments()).toBe(0);
  });

  it('lists every graph problem: unknown type and bad config', async () => {
    const wf = small();
    wf.nodes.push({ id: 'f', type: 'flaky', config: { failTimes: -1 } }, { id: 'z', type: 'teleport' });
    wf.edges.push({ source: 't', target: 'f' }, { source: 't', target: 'z' });

    const err = await createWorkflow(wf).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestError);
    expect(err.details).toEqual(
      expect.arrayContaining([expect.stringMatching(/teleport/), expect.stringMatching(/failTimes/)]),
    );
  });
});

describe('updateWorkflow', () => {
  it('replaces the editable fields and moves updatedAt', async () => {
    const saved = await createWorkflow({ ...small('before'), description: 'old' });
    await new Promise((resolve) => setTimeout(resolve, 5));

    const updated = await updateWorkflow(String(saved._id), { ...branching(), name: 'after' });
    expect(updated.name).toBe('after');
    expect(updated.nodes).toHaveLength(5);
    expect(updated.description).toBe(branching().description);
    expect(updated.updatedAt.getTime()).toBeGreaterThan(saved.updatedAt.getTime());
    expect(updated.createdAt).toEqual(saved.createdAt);
  });

  it('removes the description when the body leaves it out', async () => {
    const saved = await createWorkflow({ ...small(), description: 'old' });
    const updated = await updateWorkflow(String(saved._id), small());
    expect(updated).not.toHaveProperty('description');
  });

  it('rejects an update that adds a cycle and leaves the stored workflow unchanged', async () => {
    const saved = await createWorkflow(small());
    const cyclic = small();
    cyclic.edges.push({ source: 't', target: 'm' });

    const err = await updateWorkflow(String(saved._id), cyclic).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestError);
    const found = await Workflow.findById(saved._id).lean();
    expect(found.edges).toHaveLength(1);
  });
});

describe('ids that do not exist', () => {
  it.each(['abc', 'aaaaaaaaaaaa', String(new mongoose.Types.ObjectId())])(
    'getWorkflow and updateWorkflow give NotFoundError for "%s"',
    async (id) => {
      await expect(getWorkflow(id)).rejects.toBeInstanceOf(NotFoundError);
      await expect(updateWorkflow(id, small())).rejects.toBeInstanceOf(NotFoundError);
    },
  );
});

describe('getWorkflow and listWorkflows', () => {
  it('getWorkflow returns the full workflow', async () => {
    const saved = await createWorkflow(branching());
    const found = await getWorkflow(String(saved._id));
    expect(found.edges).toEqual(branching().edges);
  });

  it('listWorkflows: newest update first, with nodeCount and without the graph', async () => {
    const first = await createWorkflow(small('first'));
    await createWorkflow(branching());
    await new Promise((resolve) => setTimeout(resolve, 5));
    await updateWorkflow(String(first._id), small('first, edited'));

    const list = await listWorkflows();
    expect(list.map((w) => [w.name, w.nodeCount])).toEqual([
      ['first, edited', 2],
      ['Branching with Skipped State', 5],
    ]);
    expect(list[0]).not.toHaveProperty('nodes');
    expect(list[0]).not.toHaveProperty('edges');
  });
});
