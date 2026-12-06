import { Workflow } from '../models/workflow.js';
import { validateWorkflow } from '../../shared/engine.js';
import { BadRequestError, NotFoundError, isObjectIdHex } from '../errors.js';

const MAX_NAME = 100;
const MAX_DESCRIPTION = 500;

function checkWorkflowBody(body) {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new BadRequestError('request body must be a JSON object');
  }
  const { name, description, nodes, edges } = body;

  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new BadRequestError('"name" is required and must be a string');
  }
  if (name.trim().length > MAX_NAME) {
    throw new BadRequestError(`"name" must be at most ${MAX_NAME} characters`);
  }
  if (description !== undefined) {
    if (typeof description !== 'string') throw new BadRequestError('"description" must be a string');
    if (description.length > MAX_DESCRIPTION) {
      throw new BadRequestError(`"description" must be at most ${MAX_DESCRIPTION} characters`);
    }
  }

  const errors = validateWorkflow({ nodes, edges });
  if (errors.length > 0) throw new BadRequestError('invalid workflow', errors);

  return { name: name.trim(), description, nodes, edges };
}

function checkId(id) {
  if (!isObjectIdHex(id)) throw new NotFoundError('workflow not found');
}

export async function createWorkflow(body) {
  const fields = checkWorkflowBody(body);
  const workflow = await Workflow.create(fields);
  return workflow.toObject();
}

export async function updateWorkflow(id, body) {
  checkId(id);
  const { description, ...rest } = checkWorkflowBody(body);
  const update =
    description === undefined ? { $set: rest, $unset: { description: 1 } } : { $set: { ...rest, description } };

  const workflow = await Workflow.findByIdAndUpdate(id, update, {
    runValidators: true,
    returnDocument: 'after',
  }).lean();
  if (!workflow) throw new NotFoundError('workflow not found');
  return workflow;
}

export async function getWorkflow(id) {
  checkId(id);
  const workflow = await Workflow.findById(id).lean();
  if (!workflow) throw new NotFoundError('workflow not found');
  return workflow;
}

export async function listWorkflows() {
  return Workflow.aggregate([
    { $sort: { updatedAt: -1 } },
    {
      $project: {
        name: 1,
        description: 1,
        nodeCount: { $size: '$nodes' },
        createdAt: 1,
        updatedAt: 1,
      },
    },
  ]);
}
