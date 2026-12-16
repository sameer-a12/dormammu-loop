import mongoose from 'mongoose';
import { NodeState } from '../../shared/nodeStates.js';
import { errorSchema } from './run.js';
import { logEntrySchema } from './logEntry.js';

const { Schema } = mongoose;

const nodeRunSchema = new Schema(
  {
    runId: { type: Schema.Types.ObjectId, ref: 'Run', required: true },
    nodeId: { type: String, required: true },
    state: { type: String, enum: Object.values(NodeState), required: true },
    input: { type: Schema.Types.Mixed, default: null },
    output: { type: Schema.Types.Mixed, default: null },
    error: { type: errorSchema, default: null },
    attempts: { type: Number, default: 0, min: 0 },
    lastError: { type: errorSchema, default: null },
    recoveries: { type: Number, default: 0, min: 0 },
    branch: { type: String, default: null },
    queuedAt: { type: Date, default: null },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
    logs: { type: [logEntrySchema], default: [] },
    logCount: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true, minimize: false },
);

nodeRunSchema.index({ runId: 1, nodeId: 1 }, { unique: true });

export const NodeRun = mongoose.model('NodeRun', nodeRunSchema);
