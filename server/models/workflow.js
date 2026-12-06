import mongoose from 'mongoose';
const { Schema } = mongoose;
export const nodeSchema = new Schema(
  {
    id: { type: String, required: true },
    type: { type: String, required: true },
    config: { type: Schema.Types.Mixed, default: () => ({}) },
    description: { type: String },
  },
  { _id: false, minimize: false },
);

export const edgeSchema = new Schema(
  {
    source: { type: String, required: true },
    target: { type: String, required: true },
    branch: { type: String },
  },
  { _id: false },
);

const workflowSchema = new Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 100 },
    description: { type: String, maxlength: 500 },
    nodes: { type: [nodeSchema], default: [] },
    edges: { type: [edgeSchema], default: [] },
  },
  { timestamps: true, minimize: false },
);

export const Workflow = mongoose.model('Workflow', workflowSchema);
