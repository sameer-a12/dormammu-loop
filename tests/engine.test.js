import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { runWorkflow, defaultShouldSkip, EngineSetupError } from '../shared/engine.js';
import { executors } from '../shared/executors/index.js';
import { buildGraph, GraphValidationError } from '../shared/graph.js';
import { topologicalSort, CycleError } from '../shared/topologicalSort.js';

const node = (id, type, config) => (config ? { id, type, config } : { id, type });
const edge = (source, target) => ({ source, target });

const echo = { execute: (input) => input };
const boom = {
  execute: () => {
    throw new Error('boom');
  },
};

const noSleep = async () => {};

function run(graph, options = {}) {
  return runWorkflow(graph, {
    context: { sleep: noSleep },
    registry: { ...executors, echo, boom, ...options.extraExecutors },
    ...options,
  });
}

async function rejection(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error('expected the run to reject, but it resolved');
}

function deepFreeze(value) {
  if (typeof value === 'object' && value !== null) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('engine: checks before the run', () => {
  const makeSpy = () => ({ execute: vi.fn(() => ({})) });

  it('rejects zero triggers', async () => {
    const spy = makeSpy();
    const graph = { nodes: [node('a', 'spy'), node('b', 'spy')], edges: [edge('a', 'b')] };
    const err = await rejection(run(graph, { extraExecutors: { spy } }));
    expect(err).toBeInstanceOf(GraphValidationError);
    expect(err.errors).toContain('workflow must have exactly one trigger node (found 0: none)');
    expect(spy.execute).not.toHaveBeenCalled();
  });

  it('rejects two triggers', async () => {
    const spy = makeSpy();
    const graph = {
      nodes: [node('m1', 'manual'), node('m2', 'manual'), node('s', 'spy')],
      edges: [edge('m1', 's'), edge('m2', 's')],
    };
    const err = await rejection(run(graph, { extraExecutors: { spy } }));
    expect(err).toBeInstanceOf(GraphValidationError);
    expect(err.errors).toContain(
      'workflow must have exactly one trigger node (found 2: "m1", "m2")',
    );
    expect(spy.execute).not.toHaveBeenCalled();
  });

  it('rejects a trigger that has a parent', async () => {
    const spy = makeSpy();
    const graph = {
      nodes: [node('s', 'spy'), node('m', 'manual')],
      edges: [edge('s', 'm')],
    };
    const err = await rejection(run(graph, { extraExecutors: { spy } }));
    expect(err.errors).toContain('node "m": trigger "manual" must not have parents');
    expect(spy.execute).not.toHaveBeenCalled();
  });

  it('rejects a non-trigger node with no parents', async () => {
    const spy = makeSpy();
    const graph = {
      nodes: [node('m', 'manual'), node('s', 'spy'), node('loose', 'spy')],
      edges: [edge('m', 's')],
    };
    const err = await rejection(run(graph, { extraExecutors: { spy } }));
    expect(err.errors).toContain('node "loose": has no parents but is not a trigger');
    expect(spy.execute).not.toHaveBeenCalled();
  });

  it('rejects an unknown node type', async () => {
    const spy = makeSpy();
    const graph = {
      nodes: [node('m', 'manual'), node('s', 'spy'), node('e', 'notARealType')],
      edges: [edge('m', 's'), edge('s', 'e')],
    };
    const err = await rejection(run(graph, { extraExecutors: { spy } }));
    expect(err.errors).toContain('node "e": unknown type "notARealType"');
    expect(spy.execute).not.toHaveBeenCalled();
  });

  it('rejects a cycle (demo workflow 7)', async () => {
    const fixture = JSON.parse(
      readFileSync(new URL('./fixtures/workflow-7-cycle-rejection.json', import.meta.url), 'utf8'),
    );
    const err = await rejection(run(fixture));
    expect(err).toBeInstanceOf(CycleError);
  });

  it('rejects a cycle below a trigger, before any node runs', async () => {
    const spy = makeSpy();
    const graph = {
      nodes: [node('m', 'manual'), node('a', 'spy'), node('b', 'spy')],
      edges: [edge('m', 'a'), edge('a', 'b'), edge('b', 'a')],
    };
    const err = await rejection(run(graph, { extraExecutors: { spy } }));
    expect(err).toBeInstanceOf(CycleError);
    expect(spy.execute).not.toHaveBeenCalled();
  });

  it('rejects run input that is not plain JSON data', async () => {
    const graph = { nodes: [node('m', 'manual')], edges: [] };
    const err = await rejection(run(graph, { input: { fn: () => 1 } }));
    expect(err).toBeInstanceOf(TypeError);
    expect(err.message).toMatch(/plain JSON/);
  });

  it('accepts manual (a trigger) as a known type', async () => {
    const graph = {
      nodes: [node('m', 'manual'), node('t', 'transform', { set: { ok: true } })],
      edges: [edge('m', 't')],
    };
    const result = await run(graph);
    expect(result.status).toBe('success');
  });

  it('throws a setup error if a type is both a trigger and an executor', async () => {
    const graph = { nodes: [node('m', 'manual')], edges: [] };
    const err = await rejection(
      runWorkflow(graph, { registry: { ...executors, manual: echo } }),
    );
    expect(err).toBeInstanceOf(EngineSetupError);
    expect(err.message).toMatch(/both a trigger and an executor/);
  });
});

describe('engine: running', () => {
  it('runs a chain manual -> transform -> delay and passes outputs down', async () => {
    const sleep = vi.fn(async () => {});
    const graph = {
      nodes: [
        node('m', 'manual'),
        node('t', 'transform', {
          mapping: { city: 'user.address.city' },
          set: { source: 'manual' },
        }),
        node('d', 'delay', { ms: 500 }),
      ],
      edges: [edge('m', 't'), edge('t', 'd')],
    };
    const input = { user: { name: 'Asha', address: { city: 'Pune' } } };

    const result = await runWorkflow(graph, { input, context: { sleep } });

    expect(result.status).toBe('success');
    expect(result.nodeRuns.m.output).toEqual(input);
    expect(result.nodeRuns.t.input).toEqual(input);
    expect(result.nodeRuns.t.output).toEqual({ city: 'Pune', source: 'manual' });
    expect(result.nodeRuns.d.output).toEqual({ city: 'Pune', source: 'manual' });
    expect(sleep).toHaveBeenCalledWith(500);
    for (const id of ['m', 't', 'd']) expect(result.nodeRuns[id].state).toBe('success');
  });

  it('gives a node with several parents the input { parentId: output }', async () => {
    const graph = {
      nodes: [
        node('m', 'manual'),
        node('t1', 'transform', { set: { a: 1 } }),
        node('t2', 'transform', { set: { b: 2 } }),
        node('join', 'echo'),
      ],
      edges: [edge('m', 't1'), edge('m', 't2'), edge('t1', 'join'), edge('t2', 'join')],
    };
    const result = await run(graph);
    expect(result.nodeRuns.join.input).toEqual({ t1: { a: 1 }, t2: { b: 2 } });
  });

  it('gives each child its own copy of the data', async () => {
    const mutate = {
      execute: (input) => {
        input.x = 999;
        input.nested.y = 999;
        return input;
      },
    };
    const graph = {
      nodes: [node('m', 'manual'), node('mut', 'mutate'), node('read', 'echo')],
      edges: [edge('m', 'mut'), edge('m', 'read')],
    };
    const result = await run(graph, {
      input: { x: 1, nested: { y: 1 } },
      extraExecutors: { mutate },
    });
    expect(result.nodeRuns.mut.output).toEqual({ x: 999, nested: { y: 999 } });
    expect(result.nodeRuns.mut.input).toEqual({ x: 1, nested: { y: 1 } });
    expect(result.nodeRuns.read.output).toEqual({ x: 1, nested: { y: 1 } });
    expect(result.nodeRuns.m.output).toEqual({ x: 1, nested: { y: 1 } });
  });

  it('never changes the graph JSON (nodes are read-only)', async () => {
    const mutateConfig = {
      execute: (input, config) => {
        config.changed = true;
        return {};
      },
    };
    const graph = deepFreeze({
      nodes: [node('m', 'manual'), node('c', 'mutateConfig', { a: 1 })],
      edges: [edge('m', 'c')],
    });
    const result = await run(graph, { extraExecutors: { mutateConfig } });
    expect(result.nodeRuns.c.state).toBe('success');
    expect(graph.nodes[1].config).toEqual({ a: 1 });
  });

  it('passes context services plus runId and nodeId to execute', async () => {
    const seen = {};
    const look = {
      execute: (input, config, context) => {
        Object.assign(seen, context);
        return {};
      },
    };
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const graph = { nodes: [node('m', 'manual'), node('L', 'look')], edges: [edge('m', 'L')] };
    await runWorkflow(graph, {
      runId: 'run-1',
      context: { sleep: noSleep, logger },
      registry: { ...executors, look },
    });
    expect(seen.runId).toBe('run-1');
    expect(seen.nodeId).toBe('L');
    expect(seen.sleep).toBe(noSleep);
    expect(seen.logger).toBe(logger);
    expect(logger.info).toHaveBeenCalled();
  });

  it('starts ready nodes in topological order', async () => {
    const started = [];
    const record = {
      execute: (input, config, context) => {
        started.push(context.nodeId);
        return {};
      },
    };
    const graph = {
      nodes: [
        node('m', 'manual'),
        node('c', 'record'),
        node('a', 'record'),
        node('b', 'record'),
        node('d', 'record'),
      ],
      edges: [edge('m', 'c'), edge('m', 'a'), edge('m', 'b'), edge('a', 'd')],
    };
    const expected = topologicalSort(buildGraph(graph)).filter((id) => id !== 'm');

    await run(graph, { extraExecutors: { record } });
    expect(started).toEqual(expected);

    started.length = 0;
    await run(graph, { extraExecutors: { record } });
    expect(started).toEqual(expected); // same order every time
  });

  it('fills in the nodeRun shape and timestamps', async () => {
    const graph = {
      nodes: [node('m', 'manual'), node('bad', 'boom'), node('after', 'echo')],
      edges: [edge('m', 'bad'), edge('bad', 'after')],
    };
    const { nodeRuns } = await run(graph, { input: { a: 1 } });

    for (const nodeRun of Object.values(nodeRuns)) {
      expect(Object.keys(nodeRun).sort()).toEqual(
        ['branch', 'error', 'finishedAt', 'input', 'output', 'startedAt', 'state'],
      );
    }
    expect(nodeRuns.m.startedAt).toBeInstanceOf(Date);
    expect(nodeRuns.m.finishedAt.getTime()).toBeGreaterThanOrEqual(nodeRuns.m.startedAt.getTime());
    expect(nodeRuns.m.error).toBeNull();

    expect(nodeRuns.bad).toMatchObject({
      state: 'failed',
      input: { a: 1 },
      output: null,
      error: { name: 'Error', message: 'boom' },
    });
    expect(nodeRuns.bad.startedAt).toBeInstanceOf(Date);

    expect(nodeRuns.after).toMatchObject({
      state: 'skipped',
      input: null,
      output: null,
      error: null,
      startedAt: null,
    });
    expect(nodeRuns.after.finishedAt).toBeInstanceOf(Date);
  });
});

describe('engine: failures and skipping', () => {
  it('fails the node, skips its descendants, and keeps independent branches running', async () => {
    const graph = {
      nodes: [
        node('m', 'manual'),
        node('bad', 'boom'),
        node('child', 'echo'),
        node('grandchild', 'echo'),
        node('independent', 'transform', { set: { ok: true } }),
      ],
      edges: [
        edge('m', 'bad'),
        edge('bad', 'child'),
        edge('child', 'grandchild'),
        edge('m', 'independent'),
      ],
    };
    const result = await run(graph);

    expect(result.nodeRuns.bad.state).toBe('failed');
    expect(result.nodeRuns.child.state).toBe('skipped');
    expect(result.nodeRuns.grandchild.state).toBe('skipped');
    expect(result.nodeRuns.independent.state).toBe('success');
    expect(result.nodeRuns.independent.output).toEqual({ ok: true });
    expect(result.status).toBe('failed'); // rule 7
  });

  it('run status is success when no node failed (rule 7)', async () => {
    const graph = {
      nodes: [node('m', 'manual'), node('e', 'echo')],
      edges: [edge('m', 'e')],
    };
    expect((await run(graph)).status).toBe('success');
  });

  it('a Transform missing path fails the node; a null value passes', async () => {
    const graph = {
      nodes: [
        node('m', 'manual'),
        node('missing', 'transform', { mapping: { age: 'user.age' } }),
        node('isNull', 'transform', { mapping: { city: 'user.city' } }),
      ],
      edges: [edge('m', 'missing'), edge('m', 'isNull')],
    };
    const result = await run(graph, { input: { user: { city: null } } });

    expect(result.nodeRuns.missing.state).toBe('failed');
    expect(result.nodeRuns.missing.error.message).toMatch(/missing path\(s\) in input: user\.age/);
    expect(result.nodeRuns.isNull.state).toBe('success');
    expect(result.nodeRuns.isNull.output).toEqual({ city: null });
  });

  it('fails a node whose output is not plain JSON data', async () => {
    const badOutput = { execute: () => ({ fn: () => 1 }) };
    const graph = {
      nodes: [node('m', 'manual'), node('x', 'badOutput')],
      edges: [edge('m', 'x')],
    };
    const result = await run(graph, { extraExecutors: { badOutput } });
    expect(result.nodeRuns.x.state).toBe('failed');
    expect(result.nodeRuns.x.error.message).toMatch(/plain JSON/);
    expect(result.status).toBe('failed');
  });

  it('decides skip only when ALL parents are final', async () => {
    let releaseSleep;
    const sleep = () =>
      new Promise((resolve) => {
        releaseSleep = resolve;
      });

    const shouldSkip = vi.fn((node, parentRuns) => {
      shouldSkip.statesSeen = parentRuns.map((r) => [r.nodeId, r.state]);
      return defaultShouldSkip(node, parentRuns);
    });
    const probe = { execute: vi.fn(() => ({})), shouldSkip };

    const graph = {
      nodes: [
        node('m', 'manual'),
        node('fast', 'boom'),
        node('slow', 'delay', { ms: 1000 }),
        node('join', 'probe'),
      ],
      edges: [edge('m', 'fast'), edge('m', 'slow'), edge('fast', 'join'), edge('slow', 'join')],
    };

    const pending = runWorkflow(graph, {
      context: { sleep },
      registry: { ...executors, boom, probe },
    });

    await flush();
    expect(shouldSkip).not.toHaveBeenCalled();

    releaseSleep();
    const result = await pending;

    expect(shouldSkip).toHaveBeenCalledTimes(1);
    expect(shouldSkip.statesSeen).toEqual([
      ['fast', 'failed'],
      ['slow', 'success'],
    ]);
    expect(result.nodeRuns.join.state).toBe('skipped');
    expect(probe.execute).not.toHaveBeenCalled();
  });

  it('uses an executor\'s own shouldSkip when it has one', async () => {
    const neverSkip = { execute: () => ({ ran: true }), shouldSkip: () => false };
    const graph = {
      nodes: [node('m', 'manual'), node('bad', 'boom'), node('n', 'neverSkip')],
      edges: [edge('m', 'bad'), edge('bad', 'n')],
    };
    const result = await run(graph, { extraExecutors: { neverSkip } });
    expect(result.nodeRuns.n.state).toBe('success');
    expect(result.nodeRuns.n.output).toEqual({ ran: true });
  });

  it('crashes the run (rejects) on an engine-side error, not a node failure', async () => {
    const broken = {
      execute: vi.fn(() => ({})),
      shouldSkip: () => {
        throw new Error('engine bug in shouldSkip');
      },
    };
    const graph = {
      nodes: [node('m', 'manual'), node('b', 'broken')],
      edges: [edge('m', 'b')],
    };
    const err = await rejection(run(graph, { extraExecutors: { broken } }));
    expect(err.message).toBe('engine bug in shouldSkip');
    expect(broken.execute).not.toHaveBeenCalled();
  });
});



const branchEdge = (source, target, branch) => ({ source, target, branch });

const pick = {
  branches: ['true', 'false'],
  execute: (input, config) => ({ branch: config.pick, output: input }),
};

const badPick = {
  branches: ['true', 'false'],
  execute: (input, config) => config.result,
};

const join = {
  minParents: 2,
  shouldSkip: (node, parentRuns) => !parentRuns.some((r) => r.followed),
  execute: (input, config, context) => ({ followed: context.parents.filter((p) => p.followed).map((p) => p.nodeId) }),
};
const branchExecutors = { pick, badPick, join };

function ifElseGraph(choice) {
  return {
    nodes: [
      node('m', 'manual'),
      node('c', 'pick', { pick: choice }),
      node('yes', 'echo'),
      node('yesChild', 'echo'),
      node('no', 'echo'),
    ],
    edges: [
      edge('m', 'c'),
      branchEdge('c', 'yes', 'true'),
      edge('yes', 'yesChild'),
      branchEdge('c', 'no', 'false'),
    ],
  };
}

describe('engine: branching nodes', () => {
  it('runs the chosen branch with the unwrapped output and skips the other side', async () => {
    const result = await run(ifElseGraph('false'), {
      input: { temp: 30 },
      extraExecutors: branchExecutors,
    });
    expect(result.status).toBe('success');
    expect(result.nodeRuns.c).toMatchObject({ state: 'success', branch: 'false', output: { temp: 30 } });
    expect(result.nodeRuns.no).toMatchObject({ state: 'success', input: { temp: 30 } });
    expect(result.nodeRuns.yes.state).toBe('skipped');
    expect(result.nodeRuns.yesChild.state).toBe('skipped');
  });

  it('picks the other branch when the choice changes', async () => {
    const result = await run(ifElseGraph('true'), { input: { temp: 38 }, extraExecutors: branchExecutors });
    expect(result.status).toBe('success');
    expect(result.nodeRuns.yes.state).toBe('success');
    expect(result.nodeRuns.yesChild.state).toBe('success');
    expect(result.nodeRuns.no.state).toBe('skipped');
  });

  it('if without else: only a "true" edge, picks "false" -> child skipped, run success', async () => {
    const graph = {
      nodes: [node('m', 'manual'), node('c', 'pick', { pick: 'false' }), node('yes', 'echo')],
      edges: [edge('m', 'c'), branchEdge('c', 'yes', 'true')],
    };
    const result = await run(graph, { extraExecutors: branchExecutors });
    expect(result.status).toBe('success');
    expect(result.nodeRuns.c).toMatchObject({ state: 'success', branch: 'false', error: null });
    expect(result.nodeRuns.yes.state).toBe('skipped');
  });

  it.each([
    { label: 'an undeclared branch', value: { branch: 'maybe', output: {} }, msg: /undeclared branch "maybe"/ },
    { label: 'no branch', value: { output: {} }, msg: /returned no "branch"/ },
    { label: 'a non-object result', value: 'true', msg: /must return \{ branch, output \}/ },
    { label: 'null', value: null, msg: /must return \{ branch, output \}/ },
  ])('a bad branch result ($label) fails the node; the run resolves "failed"', async ({ value, msg }) => {
    const graph = {
      nodes: [
        node('m', 'manual'),
        node('c', 'badPick', { result: value }),
        node('yes', 'echo'),
        node('no', 'echo'),
      ],
      edges: [edge('m', 'c'), branchEdge('c', 'yes', 'true'), branchEdge('c', 'no', 'false')],
    };
    const result = await run(graph, { extraExecutors: branchExecutors });
    expect(result.status).toBe('failed');
    expect(result.nodeRuns.c.state).toBe('failed');
    expect(result.nodeRuns.c.error.message).toMatch(msg);
    expect(result.nodeRuns.c.branch).toBeNull();
    expect(result.nodeRuns.yes.state).toBe('skipped');
    expect(result.nodeRuns.no.state).toBe('skipped');
  });

  it('a branching node that throws keeps branch null', async () => {
    const throwingPick = {
      branches: ['true', 'false'],
      execute: () => {
        throw new Error('cannot decide');
      },
    };
    const graph = {
      nodes: [node('m', 'manual'), node('c', 'throwingPick'), node('yes', 'echo')],
      edges: [edge('m', 'c'), branchEdge('c', 'yes', 'true')],
    };
    const result = await run(graph, { extraExecutors: { throwingPick } });
    expect(result.nodeRuns.c).toMatchObject({ state: 'failed', branch: null, output: null });
  });

  it('a join after an if/else runs, because its custom shouldSkip sees "followed"', async () => {
    const graph = {
      nodes: [
        node('m', 'manual'),
        node('c', 'pick', { pick: 'true' }),
        node('yes', 'echo'),
        node('no', 'echo'),
        node('j', 'join'),
      ],
      edges: [
        edge('m', 'c'),
        branchEdge('c', 'yes', 'true'),
        branchEdge('c', 'no', 'false'),
        edge('yes', 'j'),
        edge('no', 'j'),
      ],
    };
    const result = await run(graph, { extraExecutors: branchExecutors });
    expect(result.status).toBe('success');
    expect(result.nodeRuns.no.state).toBe('skipped');
    expect(result.nodeRuns.j.state).toBe('success');
    expect(result.nodeRuns.j.output).toEqual({ followed: ['yes'] });
  });

  it('"followed" is false on the edge of the branch that was NOT picked', async () => {
    const seen = vi.fn(() => false);
    const watch = { minParents: 2, shouldSkip: seen, execute: () => ({}) };
    const graph = {
      nodes: [node('m', 'manual'), node('c', 'pick', { pick: 'true' }), node('t', 'echo'), node('j', 'watch')],
      edges: [edge('m', 'c'), branchEdge('c', 't', 'true'), edge('t', 'j'), branchEdge('c', 'j', 'false')],
    };
    await run(graph, { extraExecutors: { ...branchExecutors, watch } });
    const parentRuns = seen.mock.calls[0][1];
    expect(parentRuns.map((r) => [r.nodeId, r.state, r.followed])).toEqual([
      ['t', 'success', true],
      ['c', 'success', false],
    ]);
  });
});

describe('engine: checks for branches and minParents', () => {
  async function checkErrors(graph, extra = branchExecutors) {
    const err = await rejection(run(graph, { extraExecutors: extra }));
    expect(err).toBeInstanceOf(GraphValidationError);
    return err.errors;
  }

  it('rejects a branch label on an edge from a node that cannot branch', async () => {
    const errors = await checkErrors({
      nodes: [node('m', 'manual'), node('a', 'echo'), node('b', 'echo')],
      edges: [edge('m', 'a'), branchEdge('a', 'b', 'true')],
    });
    expect(errors).toEqual(['edge "a" -> "b": has branch "true" but "a" (echo) does not branch']);
  });

  it('rejects an edge from a branching node that has no label', async () => {
    const errors = await checkErrors({
      nodes: [node('m', 'manual'), node('c', 'pick'), node('b', 'echo')],
      edges: [edge('m', 'c'), edge('c', 'b')],
    });
    expect(errors).toEqual(['edge "c" -> "b": needs a "branch" label (one of "true", "false")']);
  });

  it('rejects an unknown branch label', async () => {
    const errors = await checkErrors({
      nodes: [node('m', 'manual'), node('c', 'pick'), node('b', 'echo')],
      edges: [edge('m', 'c'), branchEdge('c', 'b', 'yes')],
    });
    expect(errors).toEqual(['edge "c" -> "b": unknown branch "yes" (allowed: "true", "false")']);
  });

  it('rejects a node with fewer parents than its type\'s minParents', async () => {
    const errors = await checkErrors({
      nodes: [node('m', 'manual'), node('j', 'join')],
      edges: [edge('m', 'j')],
    });
    expect(errors).toEqual(['node "j": type "join" needs at least 2 parents (found 1)']);
  });

  it('rejects before any node runs', async () => {
    const spy = { execute: vi.fn(() => ({})) };
    await checkErrors(
      {
        nodes: [node('m', 'manual'), node('s', 'spy'), node('b', 'echo')],
        edges: [edge('m', 's'), branchEdge('s', 'b', 'true')],
      },
      { spy },
    );
    expect(spy.execute).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'branches: []', bad: { branches: [] } },
    { label: 'branches: "true"', bad: { branches: 'true' } },
    { label: 'branches with an empty string', bad: { branches: ['true', ''] } },
    { label: 'duplicate branches', bad: { branches: ['true', 'true'] } },
    { label: 'minParents: 0', bad: { minParents: 0 } },
    { label: 'minParents: 1.5', bad: { minParents: 1.5 } },
  ])('throws EngineSetupError for a bad declaration ($label)', async ({ bad }) => {
    const broken = { execute: () => ({}), ...bad };
    const graph = { nodes: [node('m', 'manual')], edges: [] };
    const err = await rejection(run(graph, { extraExecutors: { broken } }));
    expect(err).toBeInstanceOf(EngineSetupError);
  });
});

describe('engine: defaultShouldSkip uses "followed"', () => {
  it('returns true when any parent is not followed', () => {
    const parentRuns = [
      { nodeId: 'a', state: 'success', followed: true },
      { nodeId: 'b', state: 'success', followed: false },
    ];
    expect(defaultShouldSkip({}, parentRuns)).toBe(true);
  });

  it('returns false when all parents are followed', () => {
    const parentRuns = [
      { nodeId: 'a', state: 'success', followed: true },
      { nodeId: 'b', state: 'success', followed: true },
    ];
    expect(defaultShouldSkip({}, parentRuns)).toBe(false);
  });
});

describe('engine: per-node context (parents, attempt)', () => {
  it('passes attempt 1 and a parents summary', async () => {
    let seen;
    const look = {
      execute: (input, config, context) => {
        seen = { attempt: context.attempt, parents: context.parents };
        return {};
      },
    };
    const graph = {
      nodes: [node('m', 'manual'), node('bad', 'boom'), node('ok', 'echo'), node('L', 'look')],
      edges: [edge('m', 'bad'), edge('m', 'ok'), edge('bad', 'L'), edge('ok', 'L')],
    };
    const neverSkipLook = { ...look, shouldSkip: () => false };
    await run(graph, { extraExecutors: { look: neverSkipLook } });

    expect(seen.attempt).toBe(1);
    expect(seen.parents).toEqual([
      { nodeId: 'bad', state: 'failed', followed: false, error: { name: 'Error', message: 'boom' } },
      { nodeId: 'ok', state: 'success', followed: true, error: null },
    ]);
  });

  it('the caller\'s context cannot override runId, nodeId, parents or attempt', async () => {
    let seen;
    const look = {
      execute: (input, config, context) => {
        seen = context;
        return {};
      },
    };
    const graph = { nodes: [node('m', 'manual'), node('L', 'look')], edges: [edge('m', 'L')] };
    await runWorkflow(graph, {
      runId: 'real-run',
      context: { sleep: noSleep, runId: 'fake', nodeId: 'fake', parents: 'fake', attempt: 99 },
      registry: { ...executors, look },
    });
    expect(seen.runId).toBe('real-run');
    expect(seen.nodeId).toBe('L');
    expect(seen.attempt).toBe(1);
    expect(seen.parents).toEqual([{ nodeId: 'm', state: 'success', followed: true, error: null }]);
  });

  it('changing context.parents does not change the engine\'s node runs', async () => {
    const vandal = {
      execute: (input, config, context) => {
        context.parents[0].state = 'failed';
        context.parents[0].followed = false;
        context.parents.push({ nodeId: 'ghost' });
        return {};
      },
    };
    const graph = {
      nodes: [node('m', 'manual'), node('v', 'vandal'), node('after', 'echo')],
      edges: [edge('m', 'v'), edge('v', 'after')],
    };
    const result = await run(graph, { extraExecutors: { vandal } });
    expect(result.status).toBe('success');
    expect(result.nodeRuns.m.state).toBe('success');
    expect(result.nodeRuns.after.state).toBe('success');
  });

  it('two parallel nodes each see their own parents after an await', async () => {
    const seen = {};
    const look = {
      execute: async (input, config, context) => {
        const before = context.parents;
        await flush();
        seen[context.nodeId] = { parents: context.parents.map((p) => p.nodeId), same: before === context.parents };
        return {};
      },
    };
    const graph = {
      nodes: [
        node('m', 'manual'),
        node('a', 'echo'),
        node('b', 'echo'),
        node('L1', 'look'),
        node('L2', 'look'),
      ],
      edges: [edge('m', 'a'), edge('m', 'b'), edge('a', 'L1'), edge('b', 'L2')],
    };
    await run(graph, { extraExecutors: { look } });
    expect(seen).toEqual({
      L1: { parents: ['a'], same: true },
      L2: { parents: ['b'], same: true },
    });
  });
});
