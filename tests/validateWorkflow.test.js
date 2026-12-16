import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { validateWorkflow, runWorkflow, EngineSetupError, MAX_NODES } from '../shared/engine.js';
import { executors } from '../shared/executors/index.js';
import { GraphValidationError } from '../shared/graph.js';
import { CycleError } from '../shared/topologicalSort.js';

const node = (id, type, config) => (config ? { id, type, config } : { id, type });
const edge = (source, target) => ({ source, target });

function loadFixture(fileName) {
  return JSON.parse(readFileSync(new URL(`./fixtures/${fileName}`, import.meta.url), 'utf8'));
}

describe('validateWorkflow: valid workflows', () => {
  it.each([
    'workflow-1-linear-basics.json',
    'workflow-2-parallel-diamond.json',
    'workflow-3-retry-demo.json',
    'workflow-4-branching.json',
    'workflow-5-failure-isolation.json',
    'workflow-6-webhook.json',
    'workflow-8-idempotency.json',
  ])('accepts %s', (file) => {
    expect(validateWorkflow(loadFixture(file))).toEqual([]);
  });
});

describe('validateWorkflow: the M9 cron demo files', () => {
  const loadDemo = (fileName) =>
    JSON.parse(readFileSync(new URL(`./demo/${fileName}`, import.meta.url), 'utf8'));
  const cron = loadDemo('cronDemo.json');
  const stopped = loadDemo('cronDemoStopped.json');

  it('accepts both demo files', () => {
    expect(validateWorkflow(cron)).toEqual([]);
    expect(validateWorkflow(stopped)).toEqual([]);
  });

  it('runs every minute without email and stops with a manual trigger', () => {
    const trigger = cron.nodes.find((n) => n.id === 'tick');
    expect(trigger.type).toBe('cron');
    expect(trigger.config.pattern).toBe('* * * * *');
    expect(cron.nodes.map((n) => n.type)).not.toContain('sendEmail');
    expect(stopped.nodes.find((n) => n.id === 'tick').type).toBe('manual');
  });

  it('differs only in the trigger, so the PUT changes nothing else', () => {
    expect(stopped.name).toBe(cron.name);
    expect(stopped.edges).toEqual(cron.edges);
    expect(stopped.nodes.filter((n) => n.id !== 'tick')).toEqual(cron.nodes.filter((n) => n.id !== 'tick'));
  });
});

describe('validateWorkflow: the M10 stream demo file', () => {
  const demo = JSON.parse(readFileSync(new URL('./demo/streamDemo.json', import.meta.url), 'utf8'));
  const byId = (id) => demo.nodes.find((n) => n.id === id);

  it('accepts the demo file', () => {
    expect(validateWorkflow(demo)).toEqual([]);
  });

  it('Flaky fails twice and still succeeds: failTimes 2 is below its 4 attempts (retries 3)', () => {
    const { failTimes, retries } = byId('flaky').config;
    expect(failTimes).toBe(2);
    expect(failTimes).toBeLessThan(retries + 1);
  });

  it('has no side effects: no email, HTTP request or database write', () => {
    const types = demo.nodes.map((n) => n.type);
    for (const type of ['sendEmail', 'httpRequest', 'databaseWrite']) expect(types).not.toContain(type);
  });

  it('waits 5 s in a Delay node', () => {
    expect(byId('wait')).toMatchObject({ type: 'delay', config: { ms: 5000 } });
  });
});

describe('validateWorkflow: returns the full list of problems', () => {
  it('reports a cycle, an unknown type and bad configs together', () => {
    const graph = {
      nodes: [
        node('m', 'manual'),
        node('a', 'transform', {}),
        node('b', 'delay', { ms: -1 }),
        node('c', 'notARealType'),
      ],
      edges: [edge('m', 'a'), edge('a', 'b'), edge('b', 'a'), edge('m', 'c')],
    };
    const errors = validateWorkflow(graph);
    expect(errors).toHaveLength(4);
    expect(errors).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^graph: contains a cycle/),
        'node "c": unknown type "notARealType"',
        'node "a": invalid config: config needs "mapping" and/or "set"',
        'node "b": invalid config: config.ms must be a whole number from 0 to 86400000 (got -1)',
      ]),
    );
  });

  it('checks the config of every node type that has validateConfig', () => {
    const graph = {
      nodes: [
        node('m', 'manual'),
        node('c', 'conditional', { path: 'x', operator: 'contains', value: 1 }),
        node('f', 'flaky', { failTimes: -1 }),
        node('t', 'transform', { set: { ok: true } }),
      ],
      edges: [edge('m', 'c'), { source: 'c', target: 'f', branch: 'true' }, edge('f', 't')],
    };
    expect(validateWorkflow(graph)).toEqual([
      'node "c": invalid config: "operator" must be one of eq, neq, gt, gte, lt, lte',
      'node "f": invalid config: "failTimes" must be an integer >= 0 (got -1)',
    ]);
  });
});

describe('validateWorkflow: stage 1 (shape, ids, JSON data, size)', () => {
  it('stops after stage 1, so the unknown type is not reported yet', () => {
    const graph = {
      nodes: [
        node('a.b', 'manual'),
        node('__proto__', 'transform', { set: { ok: true } }),
        node('x', 'notARealType', { $where: 'evil' }),
      ],
      edges: [edge('a.b', '__proto__')],
    };
    expect(validateWorkflow(graph)).toEqual([
      'nodes[0]: id "a.b" must be 1-64 characters, using only letters, digits, "_" and "-"',
      'nodes[1]: id "__proto__" is a reserved word',
      'graph.nodes[2].config: key "$where" must not start with "$"',
    ]);
  });

  it('reports shape errors from validateGraph', () => {
    expect(validateWorkflow(null)).toEqual([
      'graph: must be an object with "nodes" and "edges" arrays (got null)',
    ]);
  });

  it(`rejects more than ${MAX_NODES} nodes`, () => {
    const nodes = Array.from({ length: MAX_NODES + 1 }, (_, i) => node(`n${i}`, 'manual'));
    expect(validateWorkflow({ nodes, edges: [] })).toEqual([`nodes: too many (201, max ${MAX_NODES})`]);
  });

  it('rejects a graph larger than 1 MB', () => {
    const graph = {
      nodes: [node('m', 'manual'), node('t', 'transform', { set: { big: 'x'.repeat(1024 * 1024) } })],
      edges: [edge('m', 't')],
    };
    expect(validateWorkflow(graph)).toEqual([expect.stringMatching(/^graph: too large \(\d+ bytes/)]);
  });
});

describe('validateWorkflow: trigger configs', () => {
  const SECRET = 'a1b2c3d4e5f6a7b8c9d0e1f2';
  const withTrigger = (trigger) => ({
    nodes: [trigger, node('t', 'transform', { set: { ok: true } })],
    edges: [edge(trigger.id, 't')],
  });

  it('accepts a webhook workflow and a cron workflow', () => {
    expect(validateWorkflow(withTrigger(node('hook', 'webhook', { secret: SECRET })))).toEqual([]);
    expect(
      validateWorkflow(withTrigger(node('tick', 'cron', { pattern: '*/5 * * * *', payload: { report: 'daily' } }))),
    ).toEqual([]);
  });

  it('still accepts a manual trigger with no config', () => {
    expect(validateWorkflow(withTrigger(node('m', 'manual')))).toEqual([]);
  });

  it('reports a bad trigger config with its node id', () => {
    expect(validateWorkflow(withTrigger(node('tick', 'cron', { pattern: '*' })))).toEqual([
      'node "tick": invalid config: config.pattern must have exactly 5 fields (minute hour day-of-month month day-of-week), got 1',
    ]);
    expect(validateWorkflow(withTrigger(node('tick', 'cron', { pattern: 'H * * * *' })))).toEqual([
      'node "tick": invalid config: config.pattern must not use hashed values ("H"), because they change on every tick',
    ]);
  });

  it('a webhook or cron trigger without config gets a clear problem', () => {
    expect(validateWorkflow(withTrigger(node('hook', 'webhook')))).toEqual([
      'node "hook": invalid config: config.secret is required',
    ]);
    expect(validateWorkflow(withTrigger(node('tick', 'cron')))).toEqual([
      'node "tick": invalid config: config.pattern is required',
    ]);
  });

  it('a trigger config that is an array or a string gets a clear problem', () => {
    expect(validateWorkflow(withTrigger(node('hook', 'webhook', [SECRET])))).toEqual([
      'node "hook": invalid config: config must be an object with a "secret"',
    ]);
    expect(validateWorkflow(withTrigger({ id: 'tick', type: 'cron', config: '* * * * *' }))).toEqual([
      'node "tick": invalid config: config must be an object with a "pattern"',
    ]);
  });

  it('never shows a bad webhook secret in the errors', () => {
    const secret = 'my secret pw';
    const errors = validateWorkflow(withTrigger(node('hook', 'webhook', { secret })));
    expect(errors).toHaveLength(2);
    expect(errors.join('\n')).not.toContain(secret);
  });

  it('checks retries on triggers too', () => {
    expect(validateWorkflow(withTrigger(node('hook', 'webhook', { secret: SECRET, retries: 11 })))).toEqual([
      expect.stringMatching(/^node "hook": invalid config: .*retries/),
    ]);
  });

  it('runWorkflow passes the payload through a webhook trigger', async () => {
    const result = await runWorkflow(withTrigger(node('hook', 'webhook', { secret: SECRET })), {
      input: { title: 'Disk full', priority: 'high' },
    });
    expect(result.status).toBe('success');
    expect(result.nodeRuns.hook.output).toEqual({ title: 'Disk full', priority: 'high' });
  });
});

describe('validateWorkflow: setup errors are thrown, not returned', () => {
  it('throws EngineSetupError when an executor has a validateConfig that is not a function', () => {
    const broken = { execute: () => ({}), validateConfig: 'yes' };
    const graph = { nodes: [node('m', 'manual')], edges: [] };
    expect(() => validateWorkflow(graph, { registry: { ...executors, broken } })).toThrow(EngineSetupError);
  });

  it('throws EngineSetupError when a trigger has a validateConfig that is not a function', () => {
    const triggers = { manual: { start: (p) => p, validateConfig: 'yes' } };
    const graph = { nodes: [node('m', 'manual')], edges: [] };
    expect(() => validateWorkflow(graph, { triggers })).toThrow(
      new EngineSetupError('trigger "manual": "validateConfig" must be a function'),
    );
  });
});

describe('runWorkflow uses the same checks', () => {
  it('rejects a bad config before any node runs', async () => {
    const spy = { execute: vi.fn(() => ({})) };
    const graph = {
      nodes: [node('m', 'manual'), node('s', 'spy'), node('d', 'delay', { ms: 'soon' })],
      edges: [edge('m', 's'), edge('s', 'd')],
    };
    const err = await runWorkflow(graph, { registry: { ...executors, spy } }).catch((e) => e);
    expect(err).toBeInstanceOf(GraphValidationError);
    expect(err.errors).toEqual(['node "d": invalid config: config.ms must be a whole number from 0 to 86400000 (got soon)']);
    expect(spy.execute).not.toHaveBeenCalled();
  });

  it('workflow 7: validateWorkflow lists every problem, runWorkflow throws the CycleError', async () => {
    const fixture = loadFixture('workflow-7-cycle-rejection.json');

    const errors = validateWorkflow(fixture);
    expect(errors[0]).toMatch(/^graph: contains a cycle/);
    expect(errors).toContain('workflow must have exactly one trigger node (found 0: none)');
    expect(errors.filter((e) => e.includes('invalid config'))).toHaveLength(3);

    const err = await runWorkflow(fixture).catch((e) => e);
    expect(err).toBeInstanceOf(CycleError);
  });
});

describe('validateWorkflow: node positions', () => {
  const POSITION_ERROR = 'nodes[0]: "position" must be an object with finite numbers "x" and "y"';
  const withStartPosition = (position) => {
    const workflow = loadFixture('workflow-1-linear-basics.json');
    workflow.nodes[0] = { ...workflow.nodes[0], position };
    return workflow;
  };

  it('a valid position changes nothing', () => {
    expect(validateWorkflow(withStartPosition({ x: -12.5, y: 300 }))).toEqual([]);
  });

  it.each([
    ['NaN', { x: Number.NaN, y: 0 }],
    ['Infinity', { x: 0, y: Number.POSITIVE_INFINITY }],
    ['-Infinity', { x: Number.NEGATIVE_INFINITY, y: 0 }],
  ])('rejects %s', (_label, position) => {
    expect(validateWorkflow(withStartPosition(position))).toContain(POSITION_ERROR);
  });
});
