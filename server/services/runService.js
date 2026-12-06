import { Workflow } from '../models/workflow.js';
import { Run } from '../models/run.js';
import { NodeRun } from '../models/nodeRun.js';
import { runWorkflow, validateWorkflow } from '../../shared/engine.js';
import { buildGraph } from '../../shared/graph.js';
import { topologicalSort } from '../../shared/topologicalSort.js';
import { checkJsonData } from '../../shared/jsonData.js';
import { BadRequestError, NotFoundError, isObjectIdHex } from '../errors.js';

const RUN_HISTORY_LIMIT = 50;

function toPlainError(err) {
  if (err instanceof Error) return { name: err.name, message: err.message };
  return { name: 'Error', message: String(err) };
}

async function saveNodeRun(record) {
  const { runId, nodeId, ...fields } = record;
  await NodeRun.updateOne({ runId, nodeId }, { $set: fields }, { upsert: true, runValidators: true });
}

async function markRunFailed(runId, err) {
  await Run.updateOne(
    { _id: runId },
    { $set: { status: 'failed', error: toPlainError(err), finishedAt: new Date() } },
    { runValidators: true },
  );
}

async function execute(runId, snapshot, input, context) {
  try {
    const result = await runWorkflow(snapshot, {
      input,
      context,
      runId: String(runId),
      onNodeUpdate: saveNodeRun,
    });
    // W6
    await Run.updateOne(
      { _id: runId },
      { $set: { status: result.status, finishedAt: new Date() } },
      { runValidators: true },
    );
    return result.status;
  } catch (err) {
    await markRunFailed(runId, err);
    return 'failed';
  }
}


export async function startRun(workflowId, input, { context } = {}) {
  if (!isObjectIdHex(workflowId)) throw new NotFoundError('workflow not found');
  const workflow = await Workflow.findById(workflowId).lean();
  if (!workflow) throw new NotFoundError('workflow not found');

  const runInput = input === undefined ? null : input;
  const inputProblems = checkJsonData(runInput, { label: 'input' });
  if (inputProblems.length > 0) throw new BadRequestError('invalid run input', inputProblems);

  const snapshot = { nodes: workflow.nodes, edges: workflow.edges };
  const errors = validateWorkflow(snapshot);
  if (errors.length > 0) throw new BadRequestError('workflow is no longer valid', errors);

  const run = await Run.create({ workflowId, snapshot, input: runInput, startedAt: new Date() });

  try {
    await NodeRun.insertMany(snapshot.nodes.map((node) => ({ runId: run._id, nodeId: node.id, state: 'pending' })));
  } catch (err) {
    await markRunFailed(run._id, err).catch(() => {});
    throw err;
  }

  const done = execute(run._id, snapshot, runInput, context);
  return { run: run.toObject(), done };
}


export async function listRuns(workflowId) {
  if (!isObjectIdHex(workflowId)) throw new NotFoundError('workflow not found');
  if (!(await Workflow.exists({ _id: workflowId }))) throw new NotFoundError('workflow not found');

  return Run.find({ workflowId })
    .sort({ createdAt: -1 })
    .limit(RUN_HISTORY_LIMIT)
    .select('status error startedAt finishedAt createdAt')
    .lean();
}


export async function getRun(runId) {
  if (!isObjectIdHex(runId)) throw new NotFoundError('run not found');
  const run = await Run.findById(runId).lean();
  if (!run) throw new NotFoundError('run not found');

  const nodeRuns = await NodeRun.find({ runId }).lean();
  const order = topologicalSort(buildGraph(run.snapshot));
  const position = new Map(order.map((id, index) => [id, index]));
  nodeRuns.sort((a, b) => position.get(a.nodeId) - position.get(b.nodeId));

  return { run, nodeRuns };
}
