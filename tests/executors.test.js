import { describe, it, expect, vi } from 'vitest';
import { transform } from '../shared/executors/transform.js';
import { delay, MAX_DELAY_MS } from '../shared/executors/delay.js';
import { conditional } from '../shared/executors/conditional.js';
import { merge } from '../shared/executors/merge.js';
import { flaky } from '../shared/executors/flaky.js';
import { executors } from '../shared/executors/index.js';
import { manual } from '../shared/triggers/manual.js';
import { PermanentNodeError } from '../shared/nodeErrors.js';

function thrown(fn) {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error('expected the call to throw');
}

function deepFreeze(value) {
  if (typeof value === 'object' && value !== null) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

describe('Manual trigger', () => {
  it('returns the payload as its output', () => {
    expect(manual.start({ a: 1 })).toEqual({ a: 1 });
  });

  it('uses {} when there is no payload', () => {
    expect(manual.start(undefined)).toEqual({});
  });
});

describe('Transform executor', () => {
  const input = { user: { name: 'Asha', address: { city: 'Pune' } }, items: [{ sku: 'X1' }] };

  it('copies mapped paths and adds set values', () => {
    const out = transform.execute(input, {
      mapping: { name: 'user.name', city: 'user.address.city' },
      set: { source: 'manual' },
    });
    expect(out).toEqual({ name: 'Asha', city: 'Pune', source: 'manual' });
  });

  it('reads array items by index', () => {
    expect(transform.execute(input, { mapping: { sku: 'items.0.sku' } })).toEqual({ sku: 'X1' });
  });

  it('works with only "set"', () => {
    expect(transform.execute({}, { set: { ok: true } })).toEqual({ ok: true });
  });

  it('passes a path that exists with value null', () => {
    const out = transform.execute({ user: { age: null } }, { mapping: { age: 'user.age' } });
    expect(out).toEqual({ age: null });
  });

  it('fails on a truly missing path with a PermanentNodeError (the same input on every retry)', () => {
    const err = thrown(() => transform.execute({ user: {} }, { mapping: { age: 'user.age' } }));
    expect(err).toBeInstanceOf(PermanentNodeError);
    expect(err.retryable).toBe(false);
    expect(err.message).toBe('Transform: missing path(s) in input: user.age');
  });

  it('lists every missing path in one error', () => {
    const err = thrown(() =>
      transform.execute({ user: {} }, { mapping: { age: 'user.age', name: 'user.name', ok: 'user' } }),
    );
    expect(err).toBeInstanceOf(PermanentNodeError);
    expect(err.message).toBe('Transform: missing path(s) in input: user.age, user.name');
  });

  it('fails when a path goes through null', () => {
    expect(() =>
      transform.execute({ user: null }, { mapping: { name: 'user.name' } }),
    ).toThrow(PermanentNodeError);
  });

  it('fails when a path goes through a primitive', () => {
    expect(() =>
      transform.execute({ user: 'Asha' }, { mapping: { len: 'user.length' } }),
    ).toThrow(PermanentNodeError);
  });

  it('does not treat inherited keys as present', () => {
    expect(() =>
      transform.execute({}, { mapping: { c: 'constructor' } }),
    ).toThrow(/missing path/);
  });

  it.each([
    ['no config', undefined],
    ['empty config', {}],
    ['mapping not an object', { mapping: 'user.name' }],
    ['empty path', { mapping: { a: '' } }],
    ['path with empty part', { mapping: { a: 'user..name' } }],
    ['path not a string', { mapping: { a: 5 } }],
    ['set not an object', { set: [1, 2] }],
    ['same key in mapping and set', { mapping: { a: 'user.name' }, set: { a: 1 } }],
  ])('fails on bad config: %s', (_label, config) => {
    expect(() => transform.execute(input, config)).toThrow(/invalid config/);
  });

  it('a bad config at run time stays a plain Error (the save check already rules it out)', () => {
    const err = thrown(() => transform.execute(input, {}));
    expect(err).not.toBeInstanceOf(PermanentNodeError);
    expect(err.retryable).toBeUndefined();
  });

  it('does not change its input', () => {
    const frozen = deepFreeze(structuredClone(input));
    const before = structuredClone(frozen);
    transform.execute(frozen, { mapping: { name: 'user.name' }, set: { x: 1 } });
    expect(frozen).toEqual(before);
  });
});

describe('Delay executor', () => {
  it('calls sleep(ms) and passes its input through', async () => {
    const sleep = vi.fn(async () => {});
    const data = { a: 1 };
    const out = await delay.execute(data, { ms: 250 }, { sleep });
    expect(sleep).toHaveBeenCalledWith(250);
    expect(out).toBe(data);
  });

  it('allows ms = 0', async () => {
    const sleep = vi.fn(async () => {});
    await delay.execute({}, { ms: 0 }, { sleep });
    expect(sleep).toHaveBeenCalledWith(0);
  });

  it('allows the largest ms, 24 hours', async () => {
    const sleep = vi.fn(async () => {});
    expect(MAX_DELAY_MS).toBe(86_400_000);
    expect(delay.validateConfig({ ms: MAX_DELAY_MS })).toEqual([]);
    await delay.execute({}, { ms: MAX_DELAY_MS }, { sleep });
    expect(sleep).toHaveBeenCalledWith(MAX_DELAY_MS);
  });

  it.each([
    ['missing', {}],
    ['negative', { ms: -1 }],
    ['NaN', { ms: Number.NaN }],
    ['Infinity', { ms: Number.POSITIVE_INFINITY }],
    ['a string', { ms: '100' }],
    ['not a whole number', { ms: 1.5 }],
    ['over 24 hours', { ms: 86_400_001 }],
  ])('fails when ms is %s, without sleeping', async (_label, config) => {
    const sleep = vi.fn(async () => {});
    await expect(delay.execute({}, config, { sleep })).rejects.toThrow(/config\.ms/);
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe('Conditional executor', () => {
  const cond = (path, operator, value) => ({ path, operator, value });

  it('declares the branches "true" and "false" and is registered', () => {
    expect(conditional.branches).toEqual(['true', 'false']);
    expect(executors.conditional).toBe(conditional);
  });

  it.each([
    ['eq', 35, 35, 'true'],
    ['eq', 35, 36, 'false'],
    ['neq', 35, 36, 'true'],
    ['neq', 35, 35, 'false'],
    ['gt', 35, 36, 'true'],
    ['gt', 35, 35, 'false'],
    ['gte', 35, 35, 'true'],
    ['gte', 35, 34, 'false'],
    ['lt', 35, 34, 'true'],
    ['lt', 35, 35, 'false'],
    ['lte', 35, 35, 'true'],
    ['lte', 35, 36, 'false'],
  ])('%s %s with input %s picks "%s"', (operator, value, temperature, expected) => {
    const out = conditional.execute({ temperature }, cond('temperature', operator, value));
    expect(out.branch).toBe(expected);
  });

  it('returns the input unchanged as its output', () => {
    const input = { weather: { temperature: 38 }, city: 'Pune' };
    const out = conditional.execute(input, cond('weather.temperature', 'gt', 35));
    expect(out).toEqual({ branch: 'true', output: input });
  });

  it('does not change its input', () => {
    const frozen = deepFreeze({ priority: 'high' });
    expect(() => conditional.execute(frozen, cond('priority', 'eq', 'high'))).not.toThrow();
  });

  it('eq uses strict equality: "35" is not 35', () => {
    expect(conditional.execute({ t: '35' }, cond('t', 'eq', 35)).branch).toBe('false');
  });

  it('eq works with strings, booleans and null', () => {
    expect(conditional.execute({ p: 'high' }, cond('p', 'eq', 'high')).branch).toBe('true');
    expect(conditional.execute({ ok: false }, cond('ok', 'eq', false)).branch).toBe('true');
    expect(conditional.execute({ x: null }, cond('x', 'eq', null)).branch).toBe('true');
  });

  it('fails when the path is missing, with a PermanentNodeError', () => {
    const err = thrown(() => conditional.execute({ city: 'Pune' }, cond('temperature', 'gt', 35)));
    expect(err).toBeInstanceOf(PermanentNodeError);
    expect(err.retryable).toBe(false);
    expect(err.message).toBe('Conditional: missing path in input: temperature');
  });

  it.each([
    ['a string', '36'],
    ['null', null],
    ['an object', { c: 36 }],
  ])('fails when gt gets %s instead of a number, with a PermanentNodeError', (_label, temperature) => {
    const err = thrown(() => conditional.execute({ temperature }, cond('temperature', 'gt', 35)));
    expect(err).toBeInstanceOf(PermanentNodeError);
    expect(err.retryable).toBe(false);
    expect(err.message).toMatch(/must be a number for "gt"/);
  });

  it('a bad config at run time stays a plain Error (the save check already rules it out)', () => {
    const err = thrown(() => conditional.execute({ a: 1 }, cond('a', 'contains', 1)));
    expect(err).not.toBeInstanceOf(PermanentNodeError);
    expect(err.retryable).toBeUndefined();
  });

  it.each([
    ['no config', undefined],
    ['missing path', { operator: 'eq', value: 1 }],
    ['empty path part', cond('a..b', 'eq', 1)],
    ['unknown operator', cond('a', 'contains', 1)],
    ['missing operator', { path: 'a', value: 1 }],
    ['gt with a string value', cond('a', 'gt', '35')],
    ['gt with NaN', cond('a', 'gt', Number.NaN)],
    ['eq with an object value', cond('a', 'eq', { x: 1 })],
    ['eq with an array value', cond('a', 'eq', [1])],
  ])('fails on bad config: %s', (_label, config) => {
    expect(() => conditional.execute({ a: 1 }, config)).toThrow(/Conditional: invalid config/);
  });
});

describe('Merge executor', () => {
  const parent = (nodeId, state, followed) => ({ nodeId, state, followed, error: null });

  it('needs at least 2 parents and is registered', () => {
    expect(merge.minParents).toBe(2);
    expect(merge.branches).toBeUndefined();
    expect(executors.merge).toBe(merge);
  });

  it('shouldSkip: skipped only when no parent is followed', () => {
    const none = [parent('a', 'failed', false), parent('b', 'skipped', false)];
    const one = [parent('a', 'failed', false), parent('b', 'success', true)];
    expect(merge.shouldSkip({}, none)).toBe(true);
    expect(merge.shouldSkip({}, one)).toBe(false);
  });

  it('combines outputs of all parents when every parent succeeded', () => {
    const input = { a: { price: 10 }, b: { price: 20 } };
    const parents = [parent('a', 'success', true), parent('b', 'success', true)];
    expect(merge.execute(input, {}, { parents })).toEqual({
      outputs: { a: { price: 10 }, b: { price: 20 } },
      failed: [],
      skipped: [],
    });
  });

  it('keeps successful outputs and lists failed and skipped parents', () => {
    const input = { ok: { v: 1 }, bad: null, gone: null };
    const parents = [
      parent('ok', 'success', true),
      parent('bad', 'failed', false),
      parent('gone', 'skipped', false),
    ];
    expect(merge.execute(input, {}, { parents })).toEqual({
      outputs: { ok: { v: 1 } },
      failed: ['bad'],
      skipped: ['gone'],
    });
  });

  it('lists a parent that succeeded on a branch that was not picked as skipped', () => {
    const input = { t: { v: 1 }, cond: { temperature: 30 } };
    const parents = [parent('t', 'success', true), parent('cond', 'success', false)];
    expect(merge.execute(input, {}, { parents })).toEqual({
      outputs: { t: { v: 1 } },
      failed: [],
      skipped: ['cond'],
    });
  });
});

describe('Flaky executor', () => {
  it('is registered', () => {
    expect(executors.flaky).toBe(flaky);
  });

  it('failTimes 2: fails on attempts 1 and 2, succeeds on attempt 3', () => {
    const input = { a: 1 };
    expect(() => flaky.execute(input, { failTimes: 2 }, { attempt: 1 })).toThrow(
      'Flaky: planned failure (attempt 1 of 2)',
    );
    expect(() => flaky.execute(input, { failTimes: 2 }, { attempt: 2 })).toThrow(/attempt 2 of 2/);
    expect(flaky.execute(input, { failTimes: 2 }, { attempt: 3 })).toBe(input);
  });

  it('failTimes 0 never fails', () => {
    expect(flaky.execute({ a: 1 }, { failTimes: 0 }, { attempt: 1 })).toEqual({ a: 1 });
  });

  it('failTimes 99 ("always fails") fails on attempt 1', () => {
    expect(() => flaky.execute({}, { failTimes: 99 }, { attempt: 1 })).toThrow(/planned failure/);
  });

  it.each([
    ['missing', {}],
    ['no config', undefined],
    ['negative', { failTimes: -1 }],
    ['not whole', { failTimes: 1.5 }],
    ['a string', { failTimes: '2' }],
  ])('fails when failTimes is %s', (_label, config) => {
    expect(() => flaky.execute({}, config, { attempt: 1 })).toThrow(/Flaky: invalid config/);
  });
});
