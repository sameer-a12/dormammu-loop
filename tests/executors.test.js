import { describe, it, expect, vi } from 'vitest';
import { transform } from '../shared/executors/transform.js';
import { delay } from '../shared/executors/delay.js';
import { manual } from '../shared/triggers/manual.js';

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

  it('fails on a truly missing path', () => {
    expect(() =>
      transform.execute({ user: {} }, { mapping: { age: 'user.age' } }),
    ).toThrow(/missing path\(s\) in input: user\.age/);
  });

  it('fails when a path goes through null', () => {
    expect(() =>
      transform.execute({ user: null }, { mapping: { name: 'user.name' } }),
    ).toThrow(/missing path/);
  });

  it('fails when a path goes through a primitive', () => {
    expect(() =>
      transform.execute({ user: 'Asha' }, { mapping: { len: 'user.length' } }),
    ).toThrow(/missing path/);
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

  it.each([
    ['missing', {}],
    ['negative', { ms: -1 }],
    ['NaN', { ms: Number.NaN }],
    ['Infinity', { ms: Number.POSITIVE_INFINITY }],
    ['a string', { ms: '100' }],
  ])('fails when ms is %s, without sleeping', async (_label, config) => {
    const sleep = vi.fn(async () => {});
    await expect(delay.execute({}, config, { sleep })).rejects.toThrow(/config\.ms/);
    expect(sleep).not.toHaveBeenCalled();
  });
});
