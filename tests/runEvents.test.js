import { describe, it, expect, vi, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { Run } from '../server/models/run.js';
import { NodeRun } from '../server/models/nodeRun.js';
import { logEntry, pushLog } from '../server/models/logEntry.js';
import { createWorkflow } from '../server/services/workflowService.js';
import { startRun } from '../server/services/runService.js';
import { claimSkip } from '../server/queue.js';
import { readRunState, diffRunState, openingEvents } from '../server/services/runEvents.js';
import { useMemoryMongo } from './helpers/memoryMongo.js';

useMemoryMongo();

afterEach(() => {
  vi.restoreAllMocks();
});

const T0 = new Date('2026-12-15T10:00:00.000Z');
const at = (seconds) => new Date(T0.getTime() + seconds * 1000);
const line = (message, seconds = 0, level = 'info') => ({ at: at(seconds), level, message });
const lines = (count, from = 0) => Array.from({ length: count }, (_, i) => line(`line ${from + i}`, from + i));

function node(nodeId, fields = {}) {
  return {
    nodeId,
    type: 'transform',
    state: 'pending',
    branch: null,
    attempts: 0,
    recoveries: 0,
    queuedAt: null,
    startedAt: null,
    finishedAt: null,
    error: null,
    lastError: null,
    logs: [],
    logCount: 0,
    ...fields,
  };
}

function runState(fields = {}) {
  return {
    id: 'r1',
    workflowId: 'w1',
    status: 'running',
    trigger: 'manual',
    error: null,
    startedAt: T0,
    finishedAt: null,
    logs: [line('run started (trigger: manual)')],
    logCount: 1,
    ...fields,
  };
}

const state = (run, nodes) => ({ run, nodes });

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

describe('diffRunState', () => {
  it('two equal states give no event, even when dates and errors are different objects', () => {
    const make = () =>
      state(runState(), [
        node('a', { state: 'failed', finishedAt: at(5), error: { name: 'Error', message: 'boom' }, logs: [line('x')], logCount: 1 }),
      ]);
    expect(diffRunState(make(), make())).toEqual([]);
  });

  it('a state change with one new line gives one node event with exactly those changes and that line', () => {
    const queued = line('queued');
    const started = line('attempt 1 of 4 started', 2);
    const before = state(runState(), [node('a', { queuedAt: at(1), logs: [queued], logCount: 1 })]);
    const after = state(runState(), [
      node('a', { state: 'running', queuedAt: at(1), startedAt: at(2), logs: [queued, started], logCount: 2 }),
    ]);

    expect(diffRunState(before, after)).toEqual([
      { event: 'node', data: { nodeId: 'a', changes: { state: 'running', startedAt: at(2) }, logs: [started] } },
    ]);
  });

  it('new lines without a field change give empty changes', () => {
    const before = state(runState(), [node('a', { state: 'running', logs: lines(2), logCount: 2 })]);
    const after = state(runState(), [node('a', { state: 'running', logs: lines(3), logCount: 3 })]);

    expect(diffRunState(before, after)).toEqual([
      { event: 'node', data: { nodeId: 'a', changes: {}, logs: [line('line 2', 2)] } },
    ]);
  });

  it('finds new lines by logCount, not by logs.length (the array stays at 100)', () => {
    const before = state(runState(), [node('a', { state: 'running', logs: lines(100, 20), logCount: 120 })]);
    const after = state(runState(), [node('a', { state: 'running', logs: lines(100, 21), logCount: 121 })]);

    const [event] = diffRunState(before, after);
    expect(event.data.logs).toEqual([line('line 120', 120)]);
    expect(Object.hasOwn(event.data, 'skippedLogs')).toBe(false);
  });

  it('more lines written than stored: sends the stored ones and says how many were dropped', () => {
    const before = state(runState(), [node('a', { state: 'running', logs: lines(95), logCount: 95 })]);
    const after = state(runState(), [node('a', { state: 'running', logs: lines(100, 130), logCount: 230 })]);

    const [event] = diffRunState(before, after);
    expect(event.data.logs).toEqual(lines(100, 130));
    expect(event.data.skippedLogs).toBe(35);
  });

  it('exactly 100 new lines with 100 stored drops nothing', () => {
    const before = state(runState(), [node('a', { state: 'running', logs: lines(50), logCount: 50 })]);
    const after = state(runState(), [node('a', { state: 'running', logs: lines(100, 50), logCount: 150 })]);

    const [event] = diffRunState(before, after);
    expect(event.data.logs).toHaveLength(100);
    expect(Object.hasOwn(event.data, 'skippedLogs')).toBe(false);
  });

  it('a node from before M10 (no lines on both sides) gives no event, and a logCount that goes down gives no lines', () => {
    expect(diffRunState(state(runState(), [node('old')]), state(runState(), [node('old')]))).toEqual([]);

    const before = state(runState(), [node('a', { logs: lines(3), logCount: 3 })]);
    const after = state(runState(), [node('a', { logs: lines(2), logCount: 2 })]);
    expect(diffRunState(before, after)).toEqual([]);
  });

  it('gives node events in the order of current.nodes, and compares a new node with the pending default', () => {
    const before = state(runState(), [node('start'), node('b')]);
    const after = state(runState(), [
      node('start', { state: 'success' }),
      node('b', { state: 'running' }),
      node('c', { queuedAt: at(3), logs: [line('queued', 3)], logCount: 1 }),
    ]);

    expect(diffRunState(before, after)).toEqual([
      { event: 'node', data: { nodeId: 'start', changes: { state: 'success' }, logs: [] } },
      { event: 'node', data: { nodeId: 'b', changes: { state: 'running' }, logs: [] } },
      { event: 'node', data: { nodeId: 'c', changes: { queuedAt: at(3) }, logs: [line('queued', 3)] } },
    ]);
  });

  it('a finished run gives the node events, then run, then end', () => {
    const started = line('run started (trigger: manual)');
    const finished = line('run success', 9);
    const before = state(runState(), [node('a', { state: 'running' })]);
    const after = state(runState({ status: 'success', finishedAt: at(9), logs: [started, finished], logCount: 2 }), [
      node('a', { state: 'success', finishedAt: at(8) }),
    ]);

    expect(diffRunState(before, after)).toEqual([
      { event: 'node', data: { nodeId: 'a', changes: { state: 'success', finishedAt: at(8) }, logs: [] } },
      { event: 'run', data: { changes: { status: 'success', finishedAt: at(9) }, logs: [finished] } },
      { event: 'end', data: { status: 'success' } },
    ]);
  });

  it('a field that goes from a value to missing is sent as null, so JSON keeps the key', () => {
    const before = state(runState(), [node('a', { error: { name: 'Error', message: 'boom' } })]);
    const withoutError = node('a');
    delete withoutError.error;
    const after = state(runState(), [withoutError]);

    const [event] = diffRunState(before, after);
    expect(event.data.changes).toEqual({ error: null });
    expect(JSON.stringify(event.data)).toContain('"error":null');
  });

  it('a run still running gives no end event', () => {
    const before = state(runState(), [node('a')]);
    const after = state(runState(), [node('a', { state: 'running' })]);
    expect(diffRunState(before, after).map((e) => e.event)).toEqual(['node']);
  });

  it('is pure: frozen inputs are not changed, and the same inputs give the same output', () => {
    const before = deepFreeze(state(runState(), [node('a', { logs: lines(2), logCount: 2 })]));
    const after = deepFreeze(
      state(runState({ status: 'failed', finishedAt: at(9) }), [node('a', { state: 'failed', logs: lines(3), logCount: 3 })]),
    );
    const copy = structuredClone({ before, after });

    const first = diffRunState(before, after);
    const second = diffRunState(before, after);

    expect(second).toEqual(first);
    expect({ before, after }).toEqual(copy);
    expect(first.map((e) => e.event)).toEqual(['node', 'run', 'end']);
  });
});

describe('openingEvents', () => {
  it('a running run gives only the snapshot, which is the state itself', () => {
    const current = state(runState(), [node('a')]);
    expect(openingEvents(current)).toEqual([{ event: 'snapshot', data: current }]);
  });

  it('a finished run gives the snapshot, then end', () => {
    const current = state(runState({ status: 'failed', finishedAt: at(9) }), [node('a', { state: 'failed' })]);
    expect(openingEvents(current)).toEqual([
      { event: 'snapshot', data: current },
      { event: 'end', data: { status: 'failed' } },
    ]);
  });

  it('marks dropped lines with skippedLogs in the snapshot, only where lines were dropped', () => {
    const current = state(runState(), [node('busy', { logs: lines(100, 30), logCount: 130 }), node('calm')]);
    const [{ data }] = openingEvents(current);
    expect(data.nodes[0].skippedLogs).toBe(30);
    expect(Object.hasOwn(data.nodes[1], 'skippedLogs')).toBe(false);
    expect(Object.hasOwn(data.run, 'skippedLogs')).toBe(false);
  });
});

describe('readRunState (MongoDB)', () => {
  const idleQueue = () => ({ add: vi.fn() });
  const outOfOrder = {
    name: 'out of order',
    nodes: [
      { id: 'last', type: 'transform', config: { set: { done: true } } },
      { id: 'start', type: 'manual' },
      { id: 'middle', type: 'transform', config: { set: { mid: true } } },
    ],
    edges: [
      { source: 'start', target: 'middle' },
      { source: 'middle', target: 'last' },
    ],
  };

  async function startIdleRun(workflow, options = {}) {
    const saved = await createWorkflow(workflow);
    const { run } = await startRun(String(saved._id), { secretInput: 'in' }, { queue: idleQueue(), ...options });
    return run;
  }

  it('returns only the agreed fields: no input, output, snapshot or config; nodes in topological order with types', async () => {
    const run = await startIdleRun(outOfOrder);
    const finishedAt = new Date();
    await NodeRun.updateOne(
      { runId: run._id, nodeId: 'start' },
      pushLog(
        { $set: { state: 'success', input: { secretInput: 'in' }, output: { secretOutput: 'out' }, finishedAt } },
        logEntry('info', 'success', { at: finishedAt, output: { shown: 'preview' } }),
      ),
    );

    const result = await readRunState(String(run._id));

    expect(Object.keys(result).sort()).toEqual(['nodes', 'run']);
    expect(Object.keys(result.run).sort()).toEqual([
      'error',
      'finishedAt',
      'id',
      'logCount',
      'logs',
      'startedAt',
      'status',
      'trigger',
      'workflowId',
    ]);
    expect(result.run.id).toBe(String(run._id));
    expect(result.run.workflowId).toBe(String(run.workflowId));
    expect(result.run.startedAt).toBeInstanceOf(Date);
    expect(result.nodes.map((n) => [n.nodeId, n.type])).toEqual([
      ['start', 'manual'],
      ['middle', 'transform'],
      ['last', 'transform'],
    ]);
    for (const n of result.nodes) {
      expect(Object.keys(n).sort()).toEqual([
        'attempts',
        'branch',
        'error',
        'finishedAt',
        'lastError',
        'logCount',
        'logs',
        'nodeId',
        'queuedAt',
        'recoveries',
        'startedAt',
        'state',
        'type',
      ]);
    }
    const json = JSON.stringify(result);
    expect(json).not.toContain('secretInput');
    expect(json).not.toContain('secretOutput');
    expect(json).not.toContain('"set"');
    expect(result.nodes[0].finishedAt).toBeInstanceOf(Date);
    expect(result.nodes[0].logs.at(-1).preview).toBe('{"shown":"preview"}');
  });

  it("never reads a node's config, so a webhook secret is never in the state", async () => {
    const secret = 'run-events-test-secret-0001';
    const run = await startIdleRun(
      {
        name: 'hook',
        nodes: [
          { id: 'hook', type: 'webhook', config: { secret } },
          { id: 'next', type: 'transform', config: { set: { ok: true } } },
        ],
        edges: [{ source: 'hook', target: 'next' }],
      },
      { trigger: 'webhook' },
    );
    expect(JSON.stringify(await Run.findById(run._id).lean())).toContain(secret);

    const result = await readRunState(run._id);
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(result.run.trigger).toBe('webhook');
  });

  it('a run and node run saved before M10 (no logs fields) read as [] and 0', async () => {
    const { insertedId } = await Run.collection.insertOne({
      workflowId: new mongoose.Types.ObjectId(),
      snapshot: { nodes: [{ id: 'start', type: 'manual', config: {} }], edges: [] },
      status: 'success',
      input: null,
      error: null,
      startedAt: T0,
      finishedAt: at(1),
    });
    await NodeRun.collection.insertOne({ runId: insertedId, nodeId: 'start', state: 'success', finishedAt: at(1) });

    const result = await readRunState(insertedId);

    expect(result.run).toMatchObject({ status: 'success', logs: [], logCount: 0 });
    expect(Object.hasOwn(result.run, 'trigger')).toBe(false);
    expect(result.nodes).toEqual([
      { nodeId: 'start', type: 'manual', state: 'success', finishedAt: at(1), logs: [], logCount: 0 },
    ]);
  });

  it('a snapshot node without a NodeRun reads as the pending default', async () => {
    const run = await startIdleRun(outOfOrder);
    await NodeRun.deleteOne({ runId: run._id, nodeId: 'last' });

    const result = await readRunState(run._id);

    expect(result.nodes.at(-1)).toEqual({
      nodeId: 'last',
      type: 'transform',
      state: 'pending',
      branch: null,
      attempts: 0,
      recoveries: 0,
      queuedAt: null,
      startedAt: null,
      finishedAt: null,
      error: null,
      lastError: null,
      logs: [],
      logCount: 0,
    });
  });

  it('an unknown or invalid id gives null', async () => {
    expect(await readRunState(String(new mongoose.Types.ObjectId()))).toBeNull();
    expect(await readRunState('abc')).toBeNull();
    expect(await readRunState(undefined)).toBeNull();
  });

  it('reads the Run before the NodeRuns, and reads no NodeRun when the Run read fails', async () => {
    const run = await startIdleRun(outOfOrder);
    const calls = [];
    const realFindById = Run.findById.bind(Run);
    const realFind = NodeRun.find.bind(NodeRun);
    vi.spyOn(Run, 'findById').mockImplementation((...args) => {
      calls.push('run');
      return realFindById(...args);
    });
    vi.spyOn(NodeRun, 'find').mockImplementation((...args) => {
      calls.push('nodeRuns');
      return realFind(...args);
    });

    await readRunState(run._id);
    expect(calls).toEqual(['run', 'nodeRuns']);

    vi.restoreAllMocks();
    const failing = new Error('db down');
    vi.spyOn(Run, 'findById').mockReturnValue({ select: () => ({ lean: () => Promise.reject(failing) }) });
    const nodeFind = vi.spyOn(NodeRun, 'find');

    await expect(readRunState(run._id)).rejects.toBe(failing);
    expect(nodeFind).not.toHaveBeenCalled();
  });

  it('two reads around a skip claim diff to exactly one node event', async () => {
    const run = await startIdleRun(outOfOrder);
    const before = await readRunState(run._id);

    await claimSkip(run._id, 'last');
    const after = await readRunState(run._id);
    const last = after.nodes.at(-1);

    expect(diffRunState(before, after)).toEqual([
      {
        event: 'node',
        data: {
          nodeId: 'last',
          changes: { state: 'skipped', finishedAt: last.finishedAt },
          logs: [{ at: last.finishedAt, level: 'info', message: 'skipped' }],
        },
      },
    ]);
    expect(openingEvents(before)[0].data.nodes[0].logs.map((l) => l.message)).toEqual(['queued']);
  });
});
