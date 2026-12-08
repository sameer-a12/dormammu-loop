import mongoose from 'mongoose';
import { NodeState } from '../../shared/nodeStates.js';
import { errorSchema } from './run.js';

const { Schema } = mongoose;

const nodeRunSchema = new Schema(
  {
    runId: { type: Schema.Types.ObjectId, ref: 'Run', required: true },
    nodeId: { type: String, required: true },
    state: { type: String, enum: Object.values(NodeState), required: true },
    input: { type: Schema.Types.Mixed, default: null },
    output: { type: Schema.Types.Mixed, default: null },
    error: { type: errorSchema, default: null },
    branch: { type: String, default: null },
    queuedAt: { type: Date, default: null },
    startedAt: { type: Date, default: null },
    finishedAt: { type: Date, default: null },
  },
  { timestamps: true, minimize: false },
);

nodeRunSchema.index({ runId: 1, nodeId: 1 }, { unique: true });

export const NodeRun = mongoose.model('NodeRun', nodeRunSchema);
