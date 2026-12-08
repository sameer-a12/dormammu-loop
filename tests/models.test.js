import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import mongoose from 'mongoose';
// Models are imported before useMemoryMongo(), so connectDb() waits for their indexes.
import { Workflow } from '../server/models/workflow.js';
import { Run } from '../server/models/run.js';
import { NodeRun } from '../server/models/nodeRun.js';
import { useMemoryMongo } from './helpers/memoryMongo.js';

useMemoryMongo();

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const newId = () => new mongoose.Types.ObjectId();

describe('Workflow model', () => {
  it('saves a fixture and reads it back unchanged (trimmed name, empty config kept)', async () => {
    const wf = fixture('workflow-4-branching.json');
    wf.name = `  ${wf.name}  `;
    wf.nodes[0].config = {};

    const saved = await Workflow.create(wf);
    const found = await Workflow.findById(saved._id).lean();

    expect(found.name).toBe('Branching with Skipped State');
    expect(found.description).toBe(wf.description);
    expect(found.nodes).toEqual(wf.nodes);
    expect(found.nodes[0].config).toEqual({});
    expect(found.edges).toEqual(wf.edges);
    expect(found.createdAt).toBeInstanceOf(Date);
    expect(found.updatedAt).toBeInstanceOf(Date);
  });

  it('gives a node without config an empty config object', async () => {
    const saved = await Workflow.create({ name: 'x', nodes: [{ id: 'm', type: 'manual' }], edges: [] });
    expect(saved.nodes[0].config).toEqual({});
  });

  it('drops unknown fields (default strict mode)', async () => {
    const saved = await Workflow.create({ name: 'x', nodes: [{ id: 'm', type: 'manual', position: { x: 1 } }], owner: 'bob' });
    const found = await Workflow.findById(saved._id).lean();
    expect(found.owner).toBeUndefined();
    expect(found.nodes[0].position).toBeUndefined();
  });

  it.each([
    ['a missing name', {}, 'name'],
    ['a blank name', { name: '   ' }, 'name'],
    ['a 101-character name', { name: 'x'.repeat(101) }, 'name'],
    ['a 501-character description', { name: 'x', description: 'd'.repeat(501) }, 'description'],
    ['a node without a type', { name: 'x', nodes: [{ id: 'm' }] }, 'nodes.0.type'],
  ])('rejects %s', async (_label, doc, path) => {
    const err = await Workflow.create(doc).catch((e) => e);
    expect(err).toBeInstanceOf(mongoose.Error.ValidationError);
    expect(Object.keys(err.errors)).toContain(path);
    expect(await Workflow.countDocuments()).toBe(0);
  });

  it('accepts a 100-character name', async () => {
    await expect(Workflow.create({ name: 'x'.repeat(100) })).resolves.toBeDefined();
  });
});

describe('Run model', () => {
  it('fills in the defaults and keeps the snapshot', async () => {
    const wf = fixture('workflow-4-branching.json');
    const run = await Run.create({
      workflowId: newId(),
      snapshot: { nodes: wf.nodes, edges: wf.edges },
      startedAt: new Date(),
    });
    const found = await Run.findById(run._id).lean();

    expect(found).toMatchObject({ status: 'running', input: null, error: null, finishedAt: null });
    // A node without config gets the schema default {} ("start" in this fixture).
    expect(found.snapshot.nodes).toEqual(wf.nodes.map((n) => ({ config: {}, ...n })));
    expect(found.snapshot.edges).toEqual(wf.edges);
  });

  it('only allows the statuses running, success and failed (rule 7: no "partial")', async () => {
    const err = await Run.create({ workflowId: newId(), status: 'partial', startedAt: new Date() }).catch((e) => e);
    expect(err).toBeInstanceOf(mongoose.Error.ValidationError);
    expect(Object.keys(err.errors)).toEqual(['status']);
  });

  it('stores an engine error as { name, message }', async () => {
    const run = await Run.create({
      workflowId: newId(),
      status: 'failed',
      error: { name: 'NodeUpdateError', message: 'failed to save node "a" (running): x' },
      startedAt: new Date(),
      finishedAt: new Date(),
    });
    const found = await Run.findById(run._id).lean();
    expect(found.error).toEqual({ name: 'NodeUpdateError', message: 'failed to save node "a" (running): x' });
  });

  it('has the run-history index { workflowId: 1, createdAt: -1 }', async () => {
    const indexes = await Run.collection.indexes();
    expect(indexes).toContainEqual(expect.objectContaining({ key: { workflowId: 1, createdAt: -1 } }));
  });
});

describe('NodeRun model', () => {
  const upsert = (runId, nodeId, changes) =>
    NodeRun.updateOne({ runId, nodeId }, { $set: changes }, { upsert: true, runValidators: true });

  it('has the unique index { runId: 1, nodeId: 1 }', async () => {
    const indexes = await NodeRun.collection.indexes();
    expect(indexes).toContainEqual(expect.objectContaining({ key: { runId: 1, nodeId: 1 }, unique: true }));
  });

  it('upserting the same (runId, nodeId) twice leaves one document with the latest state', async () => {
    const runId = newId();
    await upsert(runId, 'a', { state: 'running', input: { x: 1 }, startedAt: new Date() });
    await upsert(runId, 'a', { state: 'success', output: { y: 2 }, finishedAt: new Date() });
    await upsert(runId, 'a', { state: 'success', output: { y: 2 }, finishedAt: new Date() }); // a repeat

    const docs = await NodeRun.find({ runId }).lean();
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({ nodeId: 'a', state: 'success', input: { x: 1 }, output: { y: 2 } });
  });

  it('the same node id in a different run is a different document', async () => {
    await upsert(newId(), 'a', { state: 'pending' });
    await upsert(newId(), 'a', { state: 'pending' });
    expect(await NodeRun.countDocuments()).toBe(2);
  });

  it('a second create() with the same key fails with duplicate key error 11000', async () => {
    const runId = newId();
    await NodeRun.create({ runId, nodeId: 'a', state: 'pending' });
    const err = await NodeRun.create({ runId, nodeId: 'a', state: 'pending' }).catch((e) => e);
    expect(err.code).toBe(11000);
    expect(await NodeRun.countDocuments()).toBe(1);
  });

  it('keeps an empty output {} and a null input', async () => {
    const runId = newId();
    await upsert(runId, 'a', { state: 'success', input: null, output: {} });
    const doc = await NodeRun.findOne({ runId, nodeId: 'a' }).lean();
    expect(doc.input).toBeNull();
    expect(doc.output).toEqual({});
  });

  it('rejects an unknown state on create, and on an upsert with runValidators', async () => {
    const createErr = await NodeRun.create({ runId: newId(), nodeId: 'a', state: 'done' }).catch((e) => e);
    expect(createErr).toBeInstanceOf(mongoose.Error.ValidationError);

    const upsertErr = await upsert(newId(), 'a', { state: 'done' }).catch((e) => e);
    expect(upsertErr).toBeInstanceOf(mongoose.Error.ValidationError);
    expect(await NodeRun.countDocuments()).toBe(0);
  });

  it('a new NodeRun has queuedAt null, through create() and insertMany()', async () => {
    const runId = newId();
    const created = await NodeRun.create({ runId, nodeId: 'a', state: 'pending' });
    await NodeRun.insertMany([{ runId, nodeId: 'b', state: 'pending' }]);
    expect(created.queuedAt).toBeNull();
    expect((await NodeRun.findOne({ runId, nodeId: 'b' }).lean()).queuedAt).toBeNull();
  });

  it('allows exactly the engine\'s five node states', () => {
    expect(NodeRun.schema.path('state').enumValues).toEqual(['pending', 'running', 'success', 'failed', 'skipped']);
  });
});
