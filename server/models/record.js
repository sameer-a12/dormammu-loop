import mongoose from 'mongoose';

const { Schema } = mongoose;

const recordSchema = new Schema(
  {
    runId: { type: Schema.Types.ObjectId, ref: 'Run', required: true },
    nodeId: { type: String, required: true },
    table: { type: String, required: true },
    data: { type: Schema.Types.Mixed, required: true },
    createdAt: { type: Date, required: true },
    updatedAt: { type: Date, required: true },
  },
  { minimize: false },
);

recordSchema.index({ runId: 1, nodeId: 1 }, { unique: true });

export const Record = mongoose.model('Record', recordSchema, 'records');
