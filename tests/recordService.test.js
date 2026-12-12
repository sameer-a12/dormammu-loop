import { describe, it, expect } from 'vitest';
import mongoose from 'mongoose';
import { Record } from '../server/models/record.js';
import { createRecordService } from '../server/services/recordService.js';
import { useMemoryMongo } from './helpers/memoryMongo.js';

useMemoryMongo();

const newId = () => new mongoose.Types.ObjectId();

describe('recordService.writeRecord', () => {
  it('the first write inserts one row in the "records" collection with the agreed fields', async () => {
    const { writeRecord } = createRecordService();
    const runId = newId();

    const result = await writeRecord({ runId: String(runId), nodeId: 'save', table: 'orders', data: { orderId: 'A1' } });

    expect(result).toEqual({ created: true });
    expect(Record.collection.collectionName).toBe('records');
    const rows = await Record.find({}).lean();
    expect(rows).toHaveLength(1);
    const { _id, __v, createdAt, updatedAt, ...rest } = rows[0];
    expect(rest).toEqual({ runId, nodeId: 'save', table: 'orders', data: { orderId: 'A1' } });
    expect(createdAt).toBeInstanceOf(Date);
    expect(updatedAt.getTime()).toBe(createdAt.getTime());
  });

  it('a second write with the same runId and nodeId updates the same row: one row, new data, createdAt kept', async () => {
    const { writeRecord } = createRecordService();
    const runId = String(newId());
    await writeRecord({ runId, nodeId: 'save', table: 'orders', data: { v: 1 } });
    const first = await Record.findOne({}).lean();
    await new Promise((resolve) => setTimeout(resolve, 5));

    const result = await writeRecord({ runId, nodeId: 'save', table: 'orders', data: { v: 2 } });

    expect(result).toEqual({ created: false });
    const rows = await Record.find({}).lean();
    expect(rows).toHaveLength(1);
    expect(rows[0].data).toEqual({ v: 2 });
    expect(rows[0].createdAt.getTime()).toBe(first.createdAt.getTime());
    expect(rows[0].updatedAt.getTime()).toBeGreaterThan(first.updatedAt.getTime());
  });

  it('the same node in another run, or another node in the same run, gets its own row', async () => {
    const { writeRecord } = createRecordService();
    const run1 = String(newId());
    const run2 = String(newId());
    await writeRecord({ runId: run1, nodeId: 'save', table: 'orders', data: { a: 1 } });
    await writeRecord({ runId: run2, nodeId: 'save', table: 'orders', data: { a: 2 } });
    await writeRecord({ runId: run1, nodeId: 'other', table: 'orders', data: { a: 3 } });

    expect(await Record.countDocuments({})).toBe(3);
  });

  it('10 writes at the same time with the same key leave exactly one row', async () => {
    const { writeRecord } = createRecordService();
    const runId = String(newId());

    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => writeRecord({ runId, nodeId: 'save', table: 'orders', data: { i } })),
    );

    expect(await Record.countDocuments({})).toBe(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
  });

  it('has a unique index on (runId, nodeId)', async () => {
    const indexes = await Record.collection.indexes();
    const index = indexes.find((i) => i.name === 'runId_1_nodeId_1');
    expect(index).toMatchObject({ key: { runId: 1, nodeId: 1 }, unique: true });
  });

  it('does not use Mongoose timestamps: dates are only the ones writeRecord sets', () => {
    expect(Record.schema.options.timestamps).toBeFalsy();
  });
});
