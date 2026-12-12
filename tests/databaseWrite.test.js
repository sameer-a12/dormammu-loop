import { describe, it, expect, vi } from 'vitest';
import { databaseWrite, MAX_RECORD_BYTES } from '../shared/executors/databaseWrite.js';
import { executors } from '../shared/executors/index.js';
import { validateWorkflow } from '../shared/engine.js';
import { executeNode } from '../shared/steps.js';
import { triggers } from '../shared/triggers/index.js';
import { PermanentNodeError } from '../shared/nodeErrors.js';

function fakeDb() {
  return { writeRecord: vi.fn(async () => ({ created: true })) };
}

function contextWith(db) {
  return { runId: 'run1', nodeId: 'save', idempotencyKey: 'run1:save', db };
}

async function errorOf(promise) {
  return promise.then(
    () => null,
    (err) => err,
  );
}

describe('databaseWrite: config checked on save', () => {
  it('is registered as the "databaseWrite" executor', () => {
    expect(executors.databaseWrite).toBe(databaseWrite);
  });

  it('accepts a table alone, and a table with a mapping', () => {
    expect(databaseWrite.validateConfig({ table: 'orders' })).toEqual([]);
    expect(databaseWrite.validateConfig({ table: 'a'.repeat(64) })).toEqual([]);
    expect(databaseWrite.validateConfig({ table: 'order_items-2', mapping: { id: 'order.id' } })).toEqual([]);
  });

  it.each([
    ['missing', {}],
    ['not a string', { table: 5 }],
    ['empty', { table: '' }],
    ['too long', { table: 'a'.repeat(65) }],
    ['with a space', { table: 'my orders' }],
    ['with a dot', { table: 'orders.x' }],
    ['with a $', { table: '$orders' }],
  ])('rejects a table that is %s', (label, config) => {
    expect(databaseWrite.validateConfig(config)).toEqual([
      '"table" must be 1-64 characters, using only letters, digits, "_" and "-"',
    ]);
  });

  it('rejects a config that is not an object', () => {
    expect(databaseWrite.validateConfig(null)).toEqual(['config must be an object']);
  });

  it('rejects a mapping that is not an object, empty, or has a bad path', () => {
    expect(databaseWrite.validateConfig({ table: 't', mapping: ['a'] })).toEqual(['"mapping" must be an object']);
    expect(databaseWrite.validateConfig({ table: 't', mapping: {} })).toEqual(['"mapping" must have at least one field']);
    expect(databaseWrite.validateConfig({ table: 't', mapping: { a: '', b: 'x..y', c: 3 } })).toEqual([
      'mapping "a": path must be a non-empty dot path',
      'mapping "b": path must be a non-empty dot path',
      'mapping "c": path must be a non-empty dot path',
    ]);
  });

  it('saving a workflow with a bad table is rejected', () => {
    const errors = validateWorkflow({
      nodes: [
        { id: 'start', type: 'manual' },
        { id: 'save', type: 'databaseWrite', config: { table: 'bad table' } },
      ],
      edges: [{ source: 'start', target: 'save' }],
    });
    expect(errors.join('\n')).toMatch(/"table" must be 1-64 characters/);
  });
});

describe('databaseWrite: execute', () => {
  it('without a mapping writes the whole input once, keyed by runId and nodeId, and returns the input unchanged', async () => {
    const db = fakeDb();
    const input = { orderId: 'A1', total: 40 };
    const output = await databaseWrite.execute(input, { table: 'orders' }, contextWith(db));

    expect(db.writeRecord).toHaveBeenCalledTimes(1);
    expect(db.writeRecord).toHaveBeenCalledWith({ runId: 'run1', nodeId: 'save', table: 'orders', data: input });
    expect(output).toBe(input);
  });

  it('with a mapping writes only the picked fields, and still returns the input unchanged', async () => {
    const db = fakeDb();
    const input = { order: { id: 'A1', total: 40, note: 'x' } };
    const config = { table: 'orders', mapping: { orderId: 'order.id', total: 'order.total' } };
    const output = await databaseWrite.execute(input, config, contextWith(db));

    expect(db.writeRecord.mock.calls[0][0].data).toEqual({ orderId: 'A1', total: 40 });
    expect(output).toBe(input);
  });

  it('a missing mapping path is a PermanentNodeError listing every missing path, and nothing is written', async () => {
    const db = fakeDb();
    const config = { table: 'orders', mapping: { a: 'order.id', b: 'nope', c: 'order.nope' } };
    const err = await errorOf(databaseWrite.execute({ order: { id: 'A1' } }, config, contextWith(db)));

    expect(err).toBeInstanceOf(PermanentNodeError);
    expect(err.message).toBe('Database Write: missing path(s) in input: nope, order.nope');
    expect(db.writeRecord).not.toHaveBeenCalled();
  });

  it.each([
    ['null', null],
    ['an array', [1, 2]],
    ['a number', 5],
    ['a string', 'text'],
  ])('data that is %s is a PermanentNodeError', async (label, input) => {
    const db = fakeDb();
    const err = await errorOf(databaseWrite.execute(input, { table: 'orders' }, contextWith(db)));

    expect(err).toBeInstanceOf(PermanentNodeError);
    expect(err.message).toBe('Database Write: data must be a plain object');
    expect(db.writeRecord).not.toHaveBeenCalled();
  });

  it('a mapped field that is not an object is fine, because the record itself is an object', async () => {
    const db = fakeDb();
    await databaseWrite.execute({ n: 5 }, { table: 't', mapping: { n: 'n' } }, contextWith(db));
    expect(db.writeRecord.mock.calls[0][0].data).toEqual({ n: 5 });
  });

  it('data larger than 256 KB is a PermanentNodeError', async () => {
    expect(MAX_RECORD_BYTES).toBe(256 * 1024);
    const db = fakeDb();
    const input = { text: 'x'.repeat(MAX_RECORD_BYTES) };
    const err = await errorOf(databaseWrite.execute(input, { table: 'orders' }, contextWith(db)));

    expect(err).toBeInstanceOf(PermanentNodeError);
    expect(err.message).toMatch(/^Database Write: data: too large \(\d+ bytes, max 262144\)$/);
    expect(db.writeRecord).not.toHaveBeenCalled();
  });

  it('no database service is a PermanentNodeError', async () => {
    const err = await errorOf(databaseWrite.execute({ a: 1 }, { table: 'orders' }, contextWith(undefined)));
    expect(err).toBeInstanceOf(PermanentNodeError);
    expect(err.message).toBe('Database Write: no database service configured');
  });

  it('a bad config at run time is a PermanentNodeError', async () => {
    const err = await errorOf(databaseWrite.execute({ a: 1 }, { table: 'bad table' }, contextWith(fakeDb())));
    expect(err).toBeInstanceOf(PermanentNodeError);
    expect(err.message).toMatch(/^Database Write: invalid config: /);
  });
});

describe('databaseWrite through executeNode', () => {
  function call(db, input, config = { table: 'orders' }) {
    return executeNode(
      { type: 'databaseWrite', config },
      { nodeId: 'save', input, parents: [], triggers, registry: executors, services: { db }, runId: 'run1', attempt: 1 },
    );
  }

  it('success passes the input on as the output', async () => {
    expect(await call(fakeDb(), { orderId: 'A1' })).toEqual({ ok: true, output: { orderId: 'A1' }, branch: null });
  });

  it('a permanent error is not retryable', async () => {
    expect(await call(fakeDb(), null)).toEqual({
      ok: false,
      error: { name: 'PermanentNodeError', message: 'Database Write: data must be a plain object' },
      retryable: false,
    });
  });

  it('an error from the database service stays retryable', async () => {
    const db = { writeRecord: vi.fn().mockRejectedValue(new Error('connection lost')) };
    expect(await call(db, { orderId: 'A1' })).toEqual({
      ok: false,
      error: { name: 'Error', message: 'connection lost' },
      retryable: true,
    });
  });
});
