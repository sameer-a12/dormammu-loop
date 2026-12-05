import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { checkJsonData, checkNodeId, MAX_JSON_BYTES, MAX_JSON_DEPTH } from '../shared/jsonData.js';

describe('checkJsonData: allowed values', () => {
  it('accepts nested plain JSON data', () => {
    const value = { a: null, b: true, c: 'text', d: -1.5, e: [1, { f: [] }], g: {} };
    expect(checkJsonData(value)).toEqual([]);
  });

  it('accepts top-level primitives and an object with no prototype', () => {
    expect(checkJsonData(null)).toEqual([]);
    expect(checkJsonData('hello')).toEqual([]);
    expect(checkJsonData(Object.assign(Object.create(null), { a: 1 }))).toEqual([]);
  });
});

describe('checkJsonData: rejected values', () => {
  it.each([
    ['a Date', { when: new Date(0) }, 'input.when: a Date is not allowed'],
    ['undefined', { x: undefined }, 'input.x: undefined is not allowed'],
    ['NaN', { n: Number.NaN }, 'input.n: NaN is not allowed'],
    ['a hole in an array', { list: [1, , 3] }, 'input.list[1]: undefined is not allowed'],
  ])('rejects %s, naming the path', (_label, value, message) => {
    expect(checkJsonData(value, { label: 'input' })).toEqual([message]);
  });

  it('rejects undefined at the top level', () => {
    expect(checkJsonData(undefined, { label: 'input' })).toEqual(['input: undefined is not allowed']);
  });

  it('rejects a circular reference', () => {
    const value = { a: 1 };
    value.self = value;
    expect(checkJsonData(value, { label: 'output' })).toEqual([
      expect.stringMatching(/^output: must be plain JSON data \(.*circular/i),
    ]);
  });

  it('reports several problems at once', () => {
    expect(checkJsonData({ a: new Map(), b: [Number.POSITIVE_INFINITY] }, { label: 'x' })).toEqual([
      'x.a: a Map is not allowed',
      'x.b[0]: Infinity is not allowed',
    ]);
  });
});

describe('checkJsonData: key rules', () => {
  it('rejects "__proto__" as a key (as JSON.parse creates it from a request body)', () => {
    const value = JSON.parse('{"user":{"__proto__":{"isAdmin":true}}}');
    expect(checkJsonData(value, { label: 'input' })).toEqual([
      'input.user: key "__proto__" is a reserved word',
    ]);
  });

  it.each([
    ['constructor', 'is a reserved word'],
    ['prototype', 'is a reserved word'],
    ['$set', 'must not start with "$"'],
    ['a.b', 'must not contain "."'],
  ])('rejects the key "%s"', (key, problem) => {
    expect(checkJsonData({ [key]: 1 }, { label: 'config' })).toEqual([`config: key "${key}" ${problem}`]);
  });

  it('allows "$" and "." inside values, only keys are restricted', () => {
    expect(checkJsonData({ price: '$5.00', path: 'a.b' })).toEqual([]);
  });
});

describe('checkJsonData: size limit', () => {
  it('uses 1 MB by default', () => {
    expect(MAX_JSON_BYTES).toBe(1024 * 1024);
  });

  it('rejects data larger than maxBytes, counting UTF-8 bytes', () => {
    // '"é"' is 4 bytes in UTF-8 (2 quotes + 2 bytes for é), but only 3 characters.
    expect(checkJsonData('é', { label: 'output', maxBytes: 3 })).toEqual([
      'output: too large (4 bytes, max 3)',
    ]);
    expect(checkJsonData('é', { maxBytes: 4 })).toEqual([]);
  });
});

describe('checkJsonData: depth limit', () => {
  it('allows 90 levels of nesting and rejects 91, reporting it once', () => {
    const nest = (levels) => {
      let value = 'leaf';
      for (let i = 0; i < levels; i += 1) value = { a: value };
      return value;
    };
    expect(MAX_JSON_DEPTH).toBe(90);
    expect(checkJsonData(nest(90), { label: 'input' })).toEqual([]);
    expect(checkJsonData({ x: nest(90), y: nest(90) }, { label: 'input' })).toEqual([
      'input: nested too deeply (max depth 90)',
    ]);
  });
});

describe('checkNodeId', () => {
  it.each(['A', 'start', 'fetch_A', 'is-hot', 'x'.repeat(64)])('accepts "%s"', (id) => {
    expect(checkNodeId(id)).toBeNull();
  });

  it.each(['', 'a.b', 'a b', 'A->', '$x', 'x'.repeat(65), 5, null])('rejects %j', (id) => {
    expect(checkNodeId(id)).toMatch(/must be 1-64 characters/);
  });

  it.each(['__proto__', 'constructor', 'prototype'])('rejects the reserved word "%s"', (id) => {
    expect(checkNodeId(id)).toBe('is a reserved word');
  });

  it('accepts every node id in every fixture', () => {
    const dir = new URL('./fixtures/', import.meta.url);
    const files = readdirSync(dir).filter((name) => name.endsWith('.json'));
    expect(files.length).toBeGreaterThanOrEqual(5);
    for (const file of files) {
      const { nodes } = JSON.parse(readFileSync(new URL(file, dir), 'utf8'));
      for (const node of nodes) {
        expect(checkNodeId(node.id), `${file}: "${node.id}"`).toBeNull();
      }
    }
  });
});
