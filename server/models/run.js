import mongoose from 'mongoose';
import { nodeSchema, edgeSchema } from './workflow.js';
import { logEntrySchema } from './logEntry.js';

const { Schema } = mongoose;

export const RUN_STATUSES = Object.freeze(['running', 'success', 'failed']);
export const RUN_TRIGGERS = Object.freeze(['manual', 'webhook', 'cron']);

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
    trigger: { type: String, enum: RUN_TRIGGERS, required: true, default: 'manual' },
    triggerKey: { type: String },
    input: { type: Schema.Types.Mixed, default: null },

    error: { type: errorSchema, default: null },
    startedAt: { type: Date, required: true },
    finishedAt: { type: Date, default: null },
    logs: { type: [logEntrySchema], default: [] },
    logCount: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true, minimize: false },
);


runSchema.index({ workflowId: 1, createdAt: -1 });
runSchema.index(
  { triggerKey: 1 },
  { unique: true, partialFilterExpression: { triggerKey: { $type: 'string' } } },
);

export const Run = mongoose.model('Run', runSchema);
