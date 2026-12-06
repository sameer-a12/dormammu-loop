import mongoose from 'mongoose';
import { nodeSchema, edgeSchema } from './workflow.js';

const { Schema } = mongoose;

export const RUN_STATUSES = Object.freeze(['running', 'success', 'failed']);

export const errorSchema = new Schema(
  {
    name: { type: String, required: true },
    message: { type: String, required: true },
  },
  { _id: false },
);

const runSchema = new Schema(
  {
    workflowId: { type: Schema.Types.ObjectId, ref: 'Workflow', required: true },
  
    snapshot: {
      nodes: { type: [nodeSchema], default: [] },
      edges: { type: [edgeSchema], default: [] },
    },
    status: { type: String, enum: RUN_STATUSES, required: true, default: 'running' },
    input: { type: Schema.Types.Mixed, default: null },

    error: { type: errorSchema, default: null },
    startedAt: { type: Date, required: true },
    finishedAt: { type: Date, default: null },
  },
  { timestamps: true, minimize: false },
);


runSchema.index({ workflowId: 1, createdAt: -1 });

export const Run = mongoose.model('Run', runSchema);
