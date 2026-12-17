import { describe, it, expect } from 'vitest';
import {
  NODE_TYPES,
  GROUPS,
  TRIGGER_TYPES,
  BRANCH_HANDLES,
  catalogEntry,
  isTriggerType,
  branchHandlesOf,
  labelOf,
  defaultConfig,
} from '../../client/src/lib/nodeCatalog.js';
import { validateWorkflow } from '../../shared/engine.js';
import { triggers } from '../../shared/triggers/index.js';
import { executors } from '../../shared/executors/index.js';

const countingRandom = (array) => {
  for (let i = 0; i < array.length; i += 1) array[i] = i;
  return array;
};

function minimalWorkflow(type) {
  const config = defaultConfig(type);
  if (isTriggerType(type)) {
    return {
      nodes: [
        { id: 'trigger', type, config },
        { id: 'next', type: 'transform', config: { set: { ok: true } } },
      ],
      edges: [{ source: 'trigger', target: 'next' }],
    };
  }
  if (type === 'merge') {
    return {
      nodes: [
        { id: 'start', type: 'manual', config: {} },
        { id: 'a', type: 'transform', config: { set: { a: 1 } } },
        { id: 'b', type: 'transform', config: { set: { b: 2 } } },
        { id: 'node', type, config },
      ],
      edges: [
        { source: 'start', target: 'a' },
        { source: 'start', target: 'b' },
        { source: 'a', target: 'node' },
        { source: 'b', target: 'node' },
      ],
    };
  }
  return {
    nodes: [
      { id: 'start', type: 'manual', config: {} },
      { id: 'node', type, config },
    ],
    edges: [{ source: 'start', target: 'node' }],
  };
}

describe('nodeCatalog: matches the engine', () => {
  it('lists exactly the 3 triggers and 8 executors, once each', () => {
    const types = NODE_TYPES.map((entry) => entry.type);
    expect(types).toHaveLength(11);
    expect(new Set(types).size).toBe(11);
    expect([...types].sort()).toEqual([...Object.keys(triggers), ...Object.keys(executors)].sort());
  });

  it('TRIGGER_TYPES are exactly the trigger types', () => {
    expect([...TRIGGER_TYPES].sort()).toEqual(Object.keys(triggers).sort());
  });

  it('BRANCH_HANDLES are exactly the declared branches of the executors', () => {
    const declared = Object.fromEntries(
      Object.entries(executors)
        .filter(([, executor]) => executor.branches !== undefined)
        .map(([type, executor]) => [type, [...executor.branches]]),
    );
    const listed = Object.fromEntries(Object.entries(BRANCH_HANDLES).map(([type, branches]) => [type, [...branches]]));
    expect(listed).toEqual(declared);
  });

  it('isTriggerType, branchHandlesOf, labelOf and catalogEntry', () => {
    expect(isTriggerType('webhook')).toBe(true);
    expect(isTriggerType('transform')).toBe(false);
    expect(branchHandlesOf('conditional')).toEqual(['true', 'false']);
    expect(branchHandlesOf('transform')).toBeNull();
    expect(branchHandlesOf('__proto__')).toBeNull();
    expect(labelOf('httpRequest')).toBe('HTTP Request');
    expect(labelOf('notARealType')).toBe('notARealType');
    expect(catalogEntry('__proto__')).toBeNull();
  });

  it('every entry has a label and a known group', () => {
    for (const entry of NODE_TYPES) {
      expect(typeof entry.label).toBe('string');
      expect(GROUPS).toContain(entry.group);
    }
  });
});

describe('nodeCatalog: default configs', () => {
  it.each(NODE_TYPES.map((entry) => entry.type))('the default for %s passes validateWorkflow', (type) => {
    expect(validateWorkflow(minimalWorkflow(type))).toEqual([]);
  });

  it('every call returns a new object', () => {
    for (const { type } of NODE_TYPES) {
      const first = defaultConfig(type);
      const second = defaultConfig(type);
      expect(first).not.toBe(second);
      first.changed = true;
      expect(defaultConfig(type)).not.toHaveProperty('changed');
    }
    const set = defaultConfig('transform').set;
    set.ok = false;
    expect(defaultConfig('transform').set.ok).toBe(true);
  });

  it('the webhook secret comes from the random source: 32 hex characters that pass the secret rule', () => {
    const config = defaultConfig('webhook', { getRandomValues: countingRandom });
    expect(config.secret).toBe('000102030405060708090a0b0c0d0e0f');
    expect(triggers.webhook.validateConfig(config)).toEqual([]);

    const real = defaultConfig('webhook');
    expect(real.secret).toMatch(/^[0-9a-f]{32}$/);
    expect(defaultConfig('webhook').secret).not.toBe(real.secret);
  });

  it('no default has a real side effect outside the demo setup', () => {
    expect(defaultConfig('sendEmail').to).toMatch(/@example\.com$/);
    expect(defaultConfig('sendEmail')).not.toHaveProperty('toPath');
    expect(defaultConfig('databaseWrite').table).toBe('demo');
    expect(new URL(defaultConfig('httpRequest').url).host).toBe('127.0.0.1:4001');
    expect(defaultConfig('cron').pattern).toBe('0 9 1 1 *');
  });

  it('the HTTP, email and cron entries carry a note', () => {
    for (const type of ['httpRequest', 'sendEmail', 'cron']) {
      expect(catalogEntry(type).note).toEqual(expect.any(String));
    }
  });

  it('an unknown type throws', () => {
    expect(() => defaultConfig('notARealType')).toThrow(new TypeError('unknown node type "notARealType"'));
  });
});
