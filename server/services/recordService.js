import { Record } from '../models/record.js';

export function createRecordService() {
  async function writeRecord({ runId, nodeId, table, data }) {
    const now = new Date();
    const result = await Record.updateOne(
      { runId, nodeId },
      { $set: { table, data, updatedAt: now }, $setOnInsert: { createdAt: now } },
      { upsert: true, runValidators: true },
    );
    return { created: result.upsertedCount === 1 };
  }

  return Object.freeze({ writeRecord });
}
