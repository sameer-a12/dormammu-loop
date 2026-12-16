import mongoose from 'mongoose';
const { Schema } = mongoose;
const positionSchema = new Schema(
  {
    x: { type: Number, required: true },
    y: { type: Number, required: true },
  },
  { _id: false },
);

export const nodeSchema = new Schema(
  {
    id: { type: String, required: true },
    type: { type: String, required: true },
    config: { type: Schema.Types.Mixed, default: () => ({}) },
    description: { type: String },
    position: { type: positionSchema },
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
