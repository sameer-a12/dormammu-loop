import { describe, it, expect } from 'vitest';
import { DEFAULT_RETRIES, MAX_RETRIES, checkRetries, attemptsFor } from '../shared/retries.js';
import { validateWorkflow } from '../shared/engine.js';

describe('checkRetries', () => {
  it('has the agreed default and maximum', () => {
    expect(DEFAULT_RETRIES).toBe(3);
    expect(MAX_RETRIES).toBe(10);
  });

  it('accepts a config without "retries"', () => {
    expect(checkRetries({})).toEqual([]);
    expect(checkRetries({ failTimes: 2 })).toEqual([]);
  });

  it.each([0, 1, 3, 10])('accepts retries %s', (retries) => {
    expect(checkRetries({ retries })).toEqual([]);
  });

  it.each([
    [-1, '-1'],
    [11, '11'],
    [1.5, '1.5'],
    ['3', '"3"'],
    [null, 'null'],
    [true, 'true'],
  ])('rejects retries %s', (retries, shown) => {
    expect(checkRetries({ retries })).toEqual([`"retries" must be a whole number from 0 to 10 (got ${shown})`]);
  });
});

describe('attemptsFor', () => {
  it('is the default retries + 1 when the node has no "retries"', () => {
    expect(attemptsFor({ id: 'a', type: 'transform' })).toBe(4);
    expect(attemptsFor({ id: 'a', type: 'transform', config: { set: {} } })).toBe(4);
  });

  it.each([
    [0, 1],
    [1, 2],
    [10, 11],
  ])('is retries + 1: retries %s gives %s attempts', (retries, attempts) => {
    expect(attemptsFor({ id: 'a', type: 'flaky', config: { failTimes: 1, retries } })).toBe(attempts);
  });
});

describe('validateWorkflow checks "retries" on every node', () => {
  const workflow = (startConfig, flakyConfig) => ({
    nodes: [
      { id: 'start', type: 'manual', ...(startConfig && { config: startConfig }) },
      { id: 'x', type: 'flaky', config: flakyConfig },
    ],
    edges: [{ source: 'start', target: 'x' }],
  });

  it('accepts valid retries', () => {
    expect(validateWorkflow(workflow({ retries: 0 }, { failTimes: 1, retries: 10 }))).toEqual([]);
  });

  it('rejects a bad value on an executor node and on a trigger node', () => {
    expect(validateWorkflow(workflow({ retries: 11 }, { failTimes: 1, retries: -1 }))).toEqual([
      'node "start": invalid config: "retries" must be a whole number from 0 to 10 (got 11)',
      'node "x": invalid config: "retries" must be a whole number from 0 to 10 (got -1)',
    ]);
  });
});
