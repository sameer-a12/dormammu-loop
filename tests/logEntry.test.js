import { describe, it, expect } from 'vitest';
import mongoose from 'mongoose';
import { Run } from '../server/models/run.js';
import { NodeRun } from '../server/models/nodeRun.js';
import {
  MAX_LOGS,
  MAX_LOG_MESSAGE,
  LOG_LEVELS,
  logEntrySchema,
  logEntry,
  errorText,
  pushLog,
} from '../server/models/logEntry.js';
import { useMemoryMongo } from './helpers/memoryMongo.js';

useMemoryMongo();

const newId = () => new mongoose.Types.ObjectId();
const LONE_HIGH_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;
const VALIDATED = { upsert: false, runValidators: true };

describe('log entry constants and schema', () => {
  it('keeps 100 entries of at most 500 characters, at three levels', () => {
    expect(MAX_LOGS).toBe(100);
    expect(MAX_LOG_MESSAGE).toBe(500);
    expect(LOG_LEVELS).toEqual(['info', 'warn', 'error']);
    expect(Object.isFrozen(LOG_LEVELS)).toBe(true);
  });

  it('has no _id per entry', () => {
    expect(logEntrySchema.options._id).toBe(false);
    expect(logEntrySchema.path('_id')).toBeUndefined();
  });
});

describe('logEntry', () => {
  it('builds { at, level, message } and has no preview without an output', () => {
    const at = new Date('2026-12-15T10:00:00Z');
    const entry = logEntry('info', 'queued', { at });
    expect(entry).toEqual({ at, level: 'info', message: 'queued' });
    expect(Object.hasOwn(entry, 'preview')).toBe(false);
  });

  it('uses the current time when no "at" is given', () => {
    const before = Date.now();
    const { at } = logEntry('warn', 'x');
    expect(at).toBeInstanceOf(Date);
    expect(at.getTime()).toBeGreaterThanOrEqual(before);
    expect(at.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('keeps a message of exactly 500 characters unchanged', () => {
    const message = 'm'.repeat(500);
    expect(logEntry('info', message).message).toBe(message);
  });

  it('cuts a longer message to 500 characters ending with "…"', () => {
    const message = 'abcdefghij'.repeat(200);
    const cut = logEntry('error', message).message;
    expect(cut).toHaveLength(500);
    expect(cut.endsWith('…')).toBe(true);
    expect(cut.slice(0, 499)).toBe(message.slice(0, 499));
  });

  it('never cuts an emoji in half', () => {
    const split = logEntry('info', `${'a'.repeat(498)}😀${'b'.repeat(10)}`).message;
    expect(split).toBe(`${'a'.repeat(498)}…`);
    expect(LONE_HIGH_SURROGATE.test(split)).toBe(false);

    const whole = logEntry('info', `${'a'.repeat(497)}😀${'b'.repeat(10)}`).message;
    expect(whole).toBe(`${'a'.repeat(497)}😀…`);
    expect(whole).toHaveLength(500);
  });

  it('turns an output into a preview: its JSON, cut to 500 characters', () => {
    expect(logEntry('info', 'success', { output: { order: { id: 7 } } }).preview).toBe('{"order":{"id":7}}');

    const big = { text: 'x'.repeat(2000) };
    const preview = logEntry('info', 'success', { output: big }).preview;
    expect(preview).toHaveLength(500);
    expect(preview.startsWith('{"text":"xxx')).toBe(true);
    expect(preview.endsWith('…')).toBe(true);
  });

  it('a null output gives the preview "null"; an undefined output gives no preview at all', () => {
    expect(logEntry('info', 'success', { output: null }).preview).toBe('null');
    const entry = logEntry('info', 'success', { output: undefined });
    expect(Object.hasOwn(entry, 'preview')).toBe(false);
  });
});

describe('errorText', () => {
  it('gives "Name: message" for an Error and for a saved { name, message }', () => {
    expect(errorText(new TypeError('bad'))).toBe('TypeError: bad');
    expect(errorText({ name: 'PermanentNodeError', message: 'returned 404' })).toBe('PermanentNodeError: returned 404');
  });

  it('hides credentials in the message', () => {
    expect(errorText(new Error('connect to mongodb://user:secret@host failed'))).toBe(
      'Error: connect to mongodb://***@host failed',
    );
  });

  it('handles a value that is not an error', () => {
    expect(errorText('plain text')).toBe('Error: plain text');
  });
});

describe('pushLog', () => {
  const entry = { at: new Date(), level: 'info', message: 'queued' };

  it('adds $push with $each and $slice -100, and $inc logCount, keeping the update', () => {
    const update = { $set: { queuedAt: entry.at } };
    expect(pushLog(update, entry)).toEqual({
      $set: { queuedAt: entry.at },
      $push: { logs: { $each: [entry], $slice: -100 } },
      $inc: { logCount: 1 },
    });
    expect(update).toEqual({ $set: { queuedAt: entry.at } });
  });

  it('counts several entries and keeps an existing $inc', () => {
    const second = { ...entry, message: 'second' };
    expect(pushLog({ $inc: { recoveries: 1 } }, entry, second)).toEqual({
      $push: { logs: { $each: [entry, second], $slice: -100 } },
      $inc: { recoveries: 1, logCount: 2 },
    });
  });

  it('throws if the update already pushes logs or changes logCount', () => {
    const pushing = { $push: { logs: { $each: [entry] } } };
    expect(() => pushLog(pushing, entry)).toThrow(TypeError);
    expect(() => pushLog(pushing, entry)).toThrow('pushLog: the update already writes logs or logCount');
    expect(() => pushLog({ $inc: { logCount: 1 } }, entry)).toThrow(TypeError);
  });
});

describe('logs in MongoDB', () => {
  it('a new Run and a new NodeRun start with no logs and logCount 0', async () => {
    const run = await Run.create({ workflowId: newId(), startedAt: new Date() });
    const nodeRun = await NodeRun.create({ runId: run._id, nodeId: 'A', state: 'pending' });
    expect(run.toObject()).toMatchObject({ logs: [], logCount: 0 });
    expect(nodeRun.toObject()).toMatchObject({ logs: [], logCount: 0 });
  });

  it('120 pushes keep the newest 100 lines in order, and logCount counts all 120', async () => {
    const runId = newId();
    await NodeRun.create({ runId, nodeId: 'A', state: 'pending' });

    for (let i = 0; i < 120; i += 1) {
      await NodeRun.updateOne({ runId, nodeId: 'A' }, pushLog({}, logEntry('info', `line ${i}`)), VALIDATED);
    }

    const doc = await NodeRun.findOne({ runId, nodeId: 'A' }).lean();
    expect(doc.logCount).toBe(120);
    expect(doc.logs).toHaveLength(100);
    expect(doc.logs[0].message).toBe('line 20');
    expect(doc.logs.at(-1).message).toBe('line 119');
  });

  it.each([
    ['an unknown level', { at: new Date(), level: 'debug', message: 'x' }, 'logs.level'],
    ['no message', { at: new Date(), level: 'info' }, 'logs.message'],
    ['a 501-character message', { at: new Date(), level: 'info', message: 'm'.repeat(501) }, 'logs.message'],
    ['a 501-character preview', { at: new Date(), level: 'info', message: 'ok', preview: 'p'.repeat(501) }, 'logs.preview'],
    ['no time', { level: 'info', message: 'x' }, 'logs.at'],
  ])('an update that pushes %s is rejected and changes nothing', async (_label, bad, path) => {
    const runId = newId();
    await NodeRun.create({ runId, nodeId: 'A', state: 'pending' });

    const err = await NodeRun.updateOne(
      { runId, nodeId: 'A' },
      pushLog({ $set: { state: 'running' } }, bad),
      VALIDATED,
    ).catch((e) => e);

    expect(err).toBeInstanceOf(mongoose.Error.ValidationError);
    expect(Object.keys(err.errors)).toContain(path);
    expect(await NodeRun.findOne({ runId, nodeId: 'A' }).lean()).toMatchObject({
      state: 'pending',
      logs: [],
      logCount: 0,
    });
  });

  it('a document saved before M10 (no logs field) gets the array and the count on its first push', async () => {
    const runId = newId();
    await NodeRun.collection.insertOne({ runId, nodeId: 'old', state: 'pending' });

    await NodeRun.updateOne({ runId, nodeId: 'old' }, pushLog({}, logEntry('info', 'first')), VALIDATED);

    const doc = await NodeRun.findOne({ runId, nodeId: 'old' }).lean();
    expect(doc.logCount).toBe(1);
    expect(doc.logs.map((line) => line.message)).toEqual(['first']);
  });
});
