import { describe, it, expect, vi } from 'vitest';
import { runWorkflow, NodeUpdateError } from '../shared/engine.js';
import { executors } from '../shared/executors/index.js';

const node = (id, type, config) => (config ? { id, type, config } : { id, type });
const edge = (source, target) => ({ source, target });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const label = (s) => `${s.nodeId}:${s.state}`;

function deferred() {
  let resolve;
  const promise = new Promise((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function run(graph, options = {}) {
  return runWorkflow(graph, {
    context: { sleep: async () => {} },
    ...options,
    registry: { ...executors, ...options.extraExecutors },
  });
}

describe('onNodeUpdate: what is saved and when', () => {
  it('saves every change in order, with the full record', async () => {
    const saved = [];
    const graph = {
      nodes: [node('m', 'manual'), node('t', 'transform', { set: { ok: true } })],
      edges: [edge('m', 't')],
    };
    await run(graph, { runId: 'run-1', input: { a: 1 }, onNodeUpdate: (s) => saved.push(s) });

    expect(saved.map(label)).toEqual(['m:running', 'm:success', 't:running', 't:success']);
    expect(Object.keys(saved[3]).sort()).toEqual([
      'branch', 'error', 'finishedAt', 'input', 'nodeId', 'output', 'runId', 'startedAt', 'state',
    ]);
    expect(saved[3]).toMatchObject({ runId: 'run-1', nodeId: 't', input: { a: 1 }, output: { ok: true } });
    expect(saved[2]).toMatchObject({ state: 'running', input: { a: 1 }, output: null, finishedAt: null });
  });

  it('saves the trigger input as null when the run has no input', async () => {
    const saved = [];
    await run({ nodes: [node('m', 'manual')], edges: [] }, { onNodeUpdate: (s) => saved.push(s) });
    expect(saved[0]).toMatchObject({ nodeId: 'm', state: 'running', input: null });
  });

  it('write first: execute is not called until the "running" save has finished', async () => {
    const gate = deferred();
    const spy = { execute: vi.fn(() => ({})) };
    const graph = { nodes: [node('m', 'manual'), node('s', 'spy')], edges: [edge('m', 's')] };
    const onNodeUpdate = (s) => (label(s) === 's:running' ? gate.promise : undefined);

    const pending = run(graph, { extraExecutors: { spy }, onNodeUpdate });
    await flush();
    expect(spy.execute).not.toHaveBeenCalled();

    gate.resolve();
    await pending;
    expect(spy.execute).toHaveBeenCalledTimes(1);
  });

  it('children wait until the parent\'s final state is saved', async () => {
    const gate = deferred();
    const saved = [];
    const graph = {
      nodes: [node('m', 'manual'), node('a', 'transform', { set: { x: 1 } }), node('b', 'transform', { set: { y: 2 } })],
      edges: [edge('m', 'a'), edge('a', 'b')],
    };
    const onNodeUpdate = async (s) => {
      saved.push(label(s));
      if (label(s) === 'a:success') await gate.promise;
    };

    const pending = run(graph, { onNodeUpdate });
    await flush();
    expect(saved).toContain('a:success');
    expect(saved).not.toContain('b:running');

    gate.resolve();
    await pending;
    expect(saved.at(-1)).toBe('b:success');
  });

  it('diamond: Merge starts once, only after BOTH parents\' saves finished', async () => {
    const gate = deferred();
    const finished = [];
    const graph = {
      nodes: [
        node('m', 'manual'),
        node('a', 'transform', { set: { x: 1 } }),
        node('b', 'transform', { set: { y: 2 } }),
        node('j', 'merge'),
      ],
      edges: [edge('m', 'a'), edge('m', 'b'), edge('a', 'j'), edge('b', 'j')],
    };
    const onNodeUpdate = async (s) => {
      if (label(s) === 'a:success') await gate.promise; // a's save is slow
      finished.push(label(s));
    };

    const pending = run(graph, { onNodeUpdate });
    await flush();
    expect(finished).toContain('b:success');
    expect(finished).not.toContain('a:success');
    expect(finished).not.toContain('j:running');

    gate.resolve();
    const result = await pending;
    expect(finished.filter((x) => x === 'j:running')).toHaveLength(1);
    expect(finished.indexOf('j:running')).toBeGreaterThan(finished.indexOf('a:success'));
    expect(result.nodeRuns.j.output).toEqual({ outputs: { a: { x: 1 }, b: { y: 2 } }, failed: [], skipped: [] });
  });

  it('skip chain: a skipped node is saved before its child is checked', async () => {
    const gate = deferred();
    const saved = [];
    const graph = {
      nodes: [
        node('m', 'manual'),
        node('c', 'conditional', { path: 't', operator: 'gt', value: 35 }),
        node('yes', 'transform', { set: { hot: true } }),
        node('yesChild', 'transform', { set: { alert: true } }),
        node('no', 'transform', { set: { hot: false } }),
      ],
      edges: [
        edge('m', 'c'),
        { source: 'c', target: 'yes', branch: 'true' },
        edge('yes', 'yesChild'),
        { source: 'c', target: 'no', branch: 'false' },
      ],
    };
    const onNodeUpdate = async (s) => {
      saved.push(label(s));
      if (label(s) === 'yes:skipped') await gate.promise;
    };

    const pending = run(graph, { input: { t: 30 }, onNodeUpdate });
    await flush();
    expect(saved).toContain('yes:skipped');
    expect(saved).not.toContain('yesChild:skipped');

    gate.resolve();
    const result = await pending;
    expect(saved.indexOf('yesChild:skipped')).toBeGreaterThan(saved.indexOf('yes:skipped'));
    expect(result.status).toBe('success');
  });

  it('the saved record is a copy: changing it does not change the engine', async () => {
    const graph = { nodes: [node('m', 'manual'), node('t', 'transform', { set: { ok: true } })], edges: [edge('m', 't')] };
    const onNodeUpdate = (s) => {
      s.state = 'hacked';
      if (s.output) s.output.ok = 'hacked';
    };
    const result = await run(graph, { onNodeUpdate });
    expect(result.status).toBe('success');
    expect(result.nodeRuns.t).toMatchObject({ state: 'success', output: { ok: true } });
  });
});

describe('onNodeUpdate: when a save fails, the run stops', () => {
  it('a failed "running" save: rejects with NodeUpdateError, never executes the node, no more saves', async () => {
    let releaseSleep;
    const sleep = () => new Promise((resolve) => { releaseSleep = resolve; });
    const spy = { execute: vi.fn(() => ({})) };
    const saved = [];
    const graph = {
      nodes: [node('m', 'manual'), node('x', 'spy'), node('slow', 'delay', { ms: 1000 })],
      edges: [edge('m', 'x'), edge('m', 'slow')],
    };
    const onNodeUpdate = (s) => {
      if (label(s) === 'x:running') throw new Error('connection lost');
      saved.push(label(s));
    };

    const err = await runWorkflow(graph, {
      context: { sleep },
      registry: { ...executors, spy },
      onNodeUpdate,
    }).catch((e) => e);

    expect(err).toBeInstanceOf(NodeUpdateError);
    expect(err.message).toBe('failed to save node "x" (running): connection lost');
    expect(err).toMatchObject({ nodeId: 'x', state: 'running' });
    expect(err.cause.message).toBe('connection lost');
    expect(spy.execute).not.toHaveBeenCalled();

    // "slow" was already executing; its result must be ignored and never saved.
    const countAtStop = saved.length;
    releaseSleep();
    await flush();
    expect(saved).toHaveLength(countAtStop);
    expect(saved).not.toContain('slow:success');
  });

  it('a failed "success" save: rejects and the children never start', async () => {
    const child = { execute: vi.fn(() => ({})) };
    const saved = [];
    const graph = {
      nodes: [node('m', 'manual'), node('a', 'transform', { set: { x: 1 } }), node('b', 'child')],
      edges: [edge('m', 'a'), edge('a', 'b')],
    };
    const onNodeUpdate = (s) => {
      if (label(s) === 'a:success') throw new Error('disk full');
      saved.push(label(s));
    };

    const err = await run(graph, { extraExecutors: { child }, onNodeUpdate }).catch((e) => e);
    expect(err).toBeInstanceOf(NodeUpdateError);
    expect(err.message).toBe('failed to save node "a" (success): disk full');
    await flush();
    expect(child.execute).not.toHaveBeenCalled();
    expect(saved).toEqual(['m:running', 'm:success', 'a:running']);
  });
});

describe('engine data checks', () => {
  it('a node returning a Date fails, and the bad output is never saved', async () => {
    const saved = [];
    const dated = { execute: () => ({ when: new Date(0) }) };
    const graph = { nodes: [node('m', 'manual'), node('d', 'dated')], edges: [edge('m', 'd')] };
    const result = await run(graph, { extraExecutors: { dated }, onNodeUpdate: (s) => saved.push(s) });

    expect(result.nodeRuns.d.state).toBe('failed');
    expect(result.nodeRuns.d.error.message).toBe('output must be plain JSON data: output.when: a Date is not allowed');
    expect(saved.at(-1)).toMatchObject({ nodeId: 'd', state: 'failed', output: null });
  });

  it('a node output over 1 MB fails, saved with output null', async () => {
    const saved = [];
    const huge = { execute: () => ({ data: 'x'.repeat(1024 * 1024) }) };
    const graph = { nodes: [node('m', 'manual'), node('h', 'huge')], edges: [edge('m', 'h')] };
    const result = await run(graph, { extraExecutors: { huge }, onNodeUpdate: (s) => saved.push(s) });

    expect(result.nodeRuns.h.error.message).toMatch(/^output must be plain JSON data: output: too large/);
    expect(saved.at(-1)).toMatchObject({ nodeId: 'h', state: 'failed', output: null });
  });

  it('a Merge input over 1 MB: saved with input null, the node fails without executing', async () => {
    const saved = [];
    const big = { execute: () => ({ data: 'x'.repeat(600_000) }) };
    const graph = {
      nodes: [node('m', 'manual'), node('p1', 'big'), node('p2', 'big'), node('j', 'merge')],
      edges: [edge('m', 'p1'), edge('m', 'p2'), edge('p1', 'j'), edge('p2', 'j')],
    };
    const result = await run(graph, { extraExecutors: { big }, onNodeUpdate: (s) => saved.push(s) });

    expect(result.nodeRuns.p1.state).toBe('success');
    expect(result.nodeRuns.j.state).toBe('failed');
    expect(result.nodeRuns.j.error.message).toMatch(/^input must be plain JSON data: input: too large/);
    const mergeSaves = saved.filter((s) => s.nodeId === 'j');
    expect(mergeSaves.map((s) => [s.state, s.input])).toEqual([
      ['running', null],
      ['failed', null],
    ]);
  });

  it('rejects run input that is not plain JSON before anything is saved', async () => {
    const onNodeUpdate = vi.fn();
    const graph = { nodes: [node('m', 'manual')], edges: [] };
    const err = await run(graph, { input: { when: new Date(0) }, onNodeUpdate }).catch((e) => e);
    expect(err).toBeInstanceOf(TypeError);
    expect(err.message).toBe('run input must be plain JSON data: input.when: a Date is not allowed');
    expect(onNodeUpdate).not.toHaveBeenCalled();
  });

  it('still deep-copies outputs: changing the executor\'s object later changes nothing', async () => {
    const kept = { list: [1, 2] };
    const leaky = { execute: () => kept };
    const graph = { nodes: [node('m', 'manual'), node('L', 'leaky')], edges: [edge('m', 'L')] };
    const result = await run(graph, { extraExecutors: { leaky } });

    kept.list.push(3);
    expect(result.nodeRuns.L.output).toEqual({ list: [1, 2] });
    expect(result.nodeRuns.L.output).not.toBe(kept);
  });

  it('a node that returns nothing has output null and succeeds', async () => {
    const quiet = { execute: () => undefined };
    const graph = { nodes: [node('m', 'manual'), node('q', 'quiet')], edges: [edge('m', 'q')] };
    const result = await run(graph, { extraExecutors: { quiet } });
    expect(result.nodeRuns.q).toMatchObject({ state: 'success', output: null });
  });
});
