import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  getParentRuns,
  decideNode,
  prepareNode,
  executeNode,
  finalRunStatus,
} from '../shared/steps.js';
import { prepareWorkflow, EngineSetupError } from '../shared/engine.js';
import { buildGraph, GraphValidationError } from '../shared/graph.js';
import { CycleError } from '../shared/topologicalSort.js';
import { executors } from '../shared/executors/index.js';
import { triggers } from '../shared/triggers/index.js';

function loadFixture(name) {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
}

function run(state, extra = {}) {
  return { state, output: null, branch: null, error: null, ...extra };
}

function nodeRunsOf(entries) {
  return new Map(Object.entries(entries));
}

const diamond = buildGraph({
  nodes: [
    { id: 'start', type: 'manual' },
    { id: 'a', type: 'transform' },
    { id: 'b', type: 'transform' },
    { id: 'join', type: 'merge' },
    { id: 'after', type: 'transform' },
  ],
  edges: [
    { source: 'start', target: 'a' },
    { source: 'start', target: 'b' },
    { source: 'a', target: 'join' },
    { source: 'b', target: 'join' },
    { source: 'a', target: 'after' },
    { source: 'b', target: 'after' },
  ],
});

const branching = buildGraph({
  nodes: [
    { id: 'start', type: 'manual' },
    { id: 'check', type: 'conditional' },
    { id: 'hot', type: 'transform' },
    { id: 'cold', type: 'transform' },
  ],
  edges: [
    { source: 'start', target: 'check' },
    { source: 'check', target: 'hot', branch: 'true' },
    { source: 'check', target: 'cold', branch: 'false' },
  ],
});

describe('getParentRuns', () => {
  it('follows an unlabelled edge only when the parent succeeded', () => {
    const nodeRuns = nodeRunsOf({
      start: run('success'),
      a: run('success'),
      b: run('failed'),
      join: run('pending'),
      after: run('pending'),
    });
    expect(getParentRuns(diamond, 'join', nodeRuns)).toMatchObject([
      { nodeId: 'a', state: 'success', followed: true },
      { nodeId: 'b', state: 'failed', followed: false },
    ]);
  });

  it('does not follow a skipped parent', () => {
    const nodeRuns = nodeRunsOf({ start: run('success'), a: run('skipped'), b: run('success') });
    expect(getParentRuns(diamond, 'join', nodeRuns)[0]).toMatchObject({ nodeId: 'a', followed: false });
  });

  it('follows a labelled edge only when the label equals the branch the parent picked', () => {
    const nodeRuns = nodeRunsOf({ start: run('success'), check: run('success', { branch: 'true' }) });
    expect(getParentRuns(branching, 'hot', nodeRuns)).toMatchObject([{ nodeId: 'check', followed: true }]);
    expect(getParentRuns(branching, 'cold', nodeRuns)).toMatchObject([{ nodeId: 'check', followed: false }]);
  });

  it('returns no parents for the trigger', () => {
    expect(getParentRuns(diamond, 'start', nodeRunsOf({}))).toEqual([]);
  });
});

describe('decideNode', () => {
  it.each(['pending', 'running'])('waits while a parent is %s (rule 2)', (state) => {
    const nodeRuns = nodeRunsOf({ start: run('success'), a: run('success'), b: run(state) });
    expect(decideNode(diamond, executors, 'join', nodeRuns)).toBe('wait');
    expect(decideNode(diamond, executors, 'after', nodeRuns)).toBe('wait');
  });

  it('starts a node whose incoming edges are all followed', () => {
    const nodeRuns = nodeRunsOf({ start: run('success'), a: run('success'), b: run('success') });
    expect(decideNode(diamond, executors, 'a', nodeRuns)).toBe('start');
    expect(decideNode(diamond, executors, 'after', nodeRuns)).toBe('start');
  });

  it.each(['failed', 'skipped'])('skips a normal node when a parent is %s (rules 3 and 4)', (state) => {
    const nodeRuns = nodeRunsOf({ start: run('success'), a: run('success'), b: run(state) });
    expect(decideNode(diamond, executors, 'after', nodeRuns)).toBe('skip');
  });

  it('skips the branch the Conditional did not pick and starts the other (rule 5)', () => {
    const nodeRuns = nodeRunsOf({ start: run('success'), check: run('success', { branch: 'true' }) });
    expect(decideNode(branching, executors, 'hot', nodeRuns)).toBe('start');
    expect(decideNode(branching, executors, 'cold', nodeRuns)).toBe('skip');
  });

  it('starts a Merge when at least one parent succeeded (rule 6)', () => {
    const nodeRuns = nodeRunsOf({ start: run('success'), a: run('success'), b: run('failed') });
    expect(decideNode(diamond, executors, 'join', nodeRuns)).toBe('start');
  });

  it('skips a Merge when no parent succeeded (rule 6)', () => {
    const nodeRuns = nodeRunsOf({ start: run('success'), a: run('failed'), b: run('skipped') });
    expect(decideNode(diamond, executors, 'join', nodeRuns)).toBe('skip');
  });

  it('starts the trigger, which has no parents', () => {
    expect(decideNode(diamond, executors, 'start', nodeRunsOf({}))).toBe('start');
  });

  it('uses the shouldSkip of the node type when it has one', () => {
    const shouldSkip = vi.fn(() => true);
    const registry = { ...executors, transform: { ...executors.transform, shouldSkip } };
    const nodeRuns = nodeRunsOf({ start: run('success') });
    expect(decideNode(diamond, registry, 'a', nodeRuns)).toBe('skip');
    expect(shouldSkip).toHaveBeenCalledWith(diamond.nodes.get('a'), [
      expect.objectContaining({ nodeId: 'start', followed: true }),
    ]);
  });
});

describe('prepareNode', () => {
  const doneRuns = () =>
    nodeRunsOf({
      start: run('success', { output: { product: 'pen' } }),
      a: run('success', { output: { price: 120 }, startedAt: new Date(0) }),
      b: run('failed', { error: { name: 'Error', message: 'boom' } }),
    });

  it('gives the trigger a copy of the run payload', () => {
    const payload = { temperature: 40 };
    const { input, inputError } = prepareNode(diamond, 'start', { triggerId: 'start', payload, nodeRuns: doneRuns() });
    expect(input).toEqual({ temperature: 40 });
    expect(input).not.toBe(payload);
    expect(inputError).toBeNull();
  });

  it('gives a one-parent node a copy of that parent output', () => {
    const nodeRuns = doneRuns();
    const { input } = prepareNode(diamond, 'a', { triggerId: 'start', payload: null, nodeRuns });
    expect(input).toEqual({ product: 'pen' });
    input.product = 'changed';
    expect(nodeRuns.get('start').output).toEqual({ product: 'pen' });
  });

  it('gives a many-parent node one object keyed by parent id', () => {
    const { input } = prepareNode(diamond, 'join', { triggerId: 'start', payload: null, nodeRuns: doneRuns() });
    expect(input).toEqual({ a: { price: 120 }, b: null });
  });

  it('summarises the parents with only nodeId, state, followed and error', () => {
    const { parents } = prepareNode(diamond, 'join', { triggerId: 'start', payload: null, nodeRuns: doneRuns() });
    expect(parents).toEqual([
      { nodeId: 'a', state: 'success', followed: true, error: null },
      { nodeId: 'b', state: 'failed', followed: false, error: { name: 'Error', message: 'boom' } },
    ]);
  });

  it('returns input null and an inputError when the input is not plain JSON', () => {
    const nodeRuns = nodeRunsOf({ start: run('success', { output: { when: new Date(0) } }) });
    const result = prepareNode(diamond, 'a', { triggerId: 'start', payload: null, nodeRuns });
    expect(result.input).toBeNull();
    expect(result.inputError).toEqual({
      name: 'Error',
      message: expect.stringMatching(/^input must be plain JSON data: .*Date is not allowed/),
    });
  });
});

describe('executeNode', () => {
  function call(node, registry, overrides = {}) {
    return executeNode(node, {
      nodeId: 'n1',
      input: { x: 2 },
      parents: [],
      triggers,
      registry,
      services: {},
      runId: 'run1',
      attempt: 1,
      ...overrides,
    });
  }

  it('returns the output of a successful executor', async () => {
    const registry = { double: { execute: (input) => ({ y: input.x * 2 }) } };
    expect(await call({ type: 'double' }, registry)).toEqual({ ok: true, output: { y: 4 }, branch: null });
  });

  it('turns a thrown error into { ok: false, error, retryable: true } instead of throwing', async () => {
    const registry = {
      boom: {
        execute() {
          throw new TypeError('bad input');
        },
      },
      text: {
        execute() {
          throw 'plain text';
        },
      },
    };
    expect(await call({ type: 'boom' }, registry)).toEqual({
      ok: false,
      error: { name: 'TypeError', message: 'bad input' },
      retryable: true,
    });
    expect(await call({ type: 'text' }, registry)).toEqual({
      ok: false,
      error: { name: 'Error', message: 'plain text' },
      retryable: true,
    });
  });

  it('marks a throwing trigger as retryable too', async () => {
    const throwing = {
      ...triggers,
      manual: {
        start() {
          throw new Error('trigger broke');
        },
      },
    };
    expect(await call({ type: 'manual' }, {}, { triggers: throwing })).toEqual({
      ok: false,
      error: { name: 'Error', message: 'trigger broke' },
      retryable: true,
    });
  });

  it('unwraps { branch, output } for a branching executor', async () => {
    const registry = { pick: { branches: ['yes', 'no'], execute: () => ({ branch: 'no', output: { a: 1 } }) } };
    expect(await call({ type: 'pick' }, registry)).toEqual({ ok: true, output: { a: 1 }, branch: 'no' });
  });

  it('fails when a branching executor returns an undeclared branch', async () => {
    const registry = { pick: { branches: ['yes', 'no'], execute: () => ({ branch: 'maybe', output: null }) } };
    const result = await call({ type: 'pick' }, registry);
    expect(result.ok).toBe(false);
    expect(result.retryable).toBe(false);
    expect(result.error.message).toMatch(/undeclared branch "maybe"/);
  });

  it('a branching executor that returns no "branch" is not retryable either', async () => {
    const registry = { pick: { branches: ['yes', 'no'], execute: () => ({ output: 1 }) } };
    const result = await call({ type: 'pick' }, registry);
    expect(result).toMatchObject({ ok: false, retryable: false });
    expect(result.error.message).toMatch(/returned no "branch"/);
  });

  it('turns an undefined output into null', async () => {
    const registry = { nothing: { execute: () => undefined } };
    expect(await call({ type: 'nothing' }, registry)).toEqual({ ok: true, output: null, branch: null });
  });

  it('fails when the output is not plain JSON', async () => {
    const registry = { dated: { execute: () => ({ when: new Date(0) }) } };
    const result = await call({ type: 'dated' }, registry);
    expect(result.ok).toBe(false);
    expect(result.retryable).toBe(false);
    expect(result.error.message).toMatch(/^output must be plain JSON data: /);
  });

  it('passes copies of input and config, plus the services and node details in context', async () => {
    const execute = vi.fn(() => null);
    const input = { x: 2 };
    const node = { type: 'spy', config: { k: 1 } };
    const parents = [{ nodeId: 'p', state: 'success', followed: true, error: null }];
    await call(node, { spy: { execute } }, { input, parents, services: { logger: 'L' }, attempt: 3 });

    const [gotInput, gotConfig, gotContext] = execute.mock.calls[0];
    expect(gotInput).toEqual(input);
    expect(gotInput).not.toBe(input);
    expect(gotConfig).toEqual({ k: 1 });
    expect(gotConfig).not.toBe(node.config);
    expect(gotContext).toEqual({ logger: 'L', runId: 'run1', nodeId: 'n1', parents, attempt: 3 });
  });

  it('calls start() for a trigger instead of an executor', async () => {
    expect(await call({ type: 'manual' }, {}, { input: { p: 1 } })).toEqual({
      ok: true,
      output: { p: 1 },
      branch: null,
    });
  });
});

describe('finalRunStatus', () => {
  it.each(['pending', 'running'])('is running while any node is %s', (state) => {
    expect(finalRunStatus(['success', state, 'skipped'])).toBe('running');
  });

  it('is success when every node succeeded or was skipped', () => {
    expect(finalRunStatus(['success', 'skipped', 'success'])).toBe('success');
    expect(finalRunStatus(['skipped', 'skipped'])).toBe('success');
  });

  it('is failed when any node failed (rule 7)', () => {
    expect(finalRunStatus(['success', 'failed', 'skipped'])).toBe('failed');
  });
});

describe('planning steps are synchronous', () => {
  it('getParentRuns, decideNode, prepareNode and finalRunStatus return plain values, not promises', () => {
    const nodeRuns = nodeRunsOf({ start: run('success', { output: {} }) });
    const results = [
      getParentRuns(diamond, 'a', nodeRuns),
      decideNode(diamond, executors, 'a', nodeRuns),
      prepareNode(diamond, 'a', { triggerId: 'start', payload: null, nodeRuns }),
      finalRunStatus(['success']),
    ];
    for (const result of results) expect(result).not.toBeInstanceOf(Promise);
  });
});

describe('prepareWorkflow', () => {
  it('returns the graph, the topological order and the trigger id', () => {
    const { graph, order, triggerId } = prepareWorkflow(loadFixture('workflow-2-parallel-diamond.json'));
    expect(triggerId).toBe('start');
    expect(graph.nodes.size).toBe(6);
    expect(order[0]).toBe('start');
    expect(order.at(-1)).toBe('notify');
  });

  it('throws CycleError for a cycle', () => {
    expect(() => prepareWorkflow(loadFixture('workflow-7-cycle-rejection.json'))).toThrow(CycleError);
  });

  it('throws GraphValidationError for an unknown node type', () => {
    const graphJson = {
      nodes: [
        { id: 'start', type: 'manual' },
        { id: 'x', type: 'teleport' },
      ],
      edges: [{ source: 'start', target: 'x' }],
    };
    expect(() => prepareWorkflow(graphJson)).toThrow(GraphValidationError);
  });

  it('runs the engine setup check first and throws EngineSetupError for a broken registry', () => {
    const registry = { ...executors, broken: {} };
    expect(() => prepareWorkflow(loadFixture('workflow-7-cycle-rejection.json'), { registry })).toThrow(
      EngineSetupError,
    );
  });
});
