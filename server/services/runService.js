import { Workflow } from '../models/workflow.js';
import { Run } from '../models/run.js';
import { NodeRun } from '../models/nodeRun.js';
import { validateWorkflow, prepareWorkflow } from '../../shared/engine.js';
import { toPlainError } from '../../shared/steps.js';
import { buildGraph } from '../../shared/graph.js';
import { topologicalSort } from '../../shared/topologicalSort.js';
import { checkJsonData } from '../../shared/jsonData.js';
import { BadRequestError, NotFoundError, ServiceUnavailableError, isObjectIdHex } from '../errors.js';
import { hideCredentials } from '../db.js';
import { claimAndEnqueue } from '../queue.js';

const RUN_HISTORY_LIMIT = 50;

async function markRunFailed(runId, err) {
  try {
    await Run.updateOne(
      { _id: runId, status: 'running' },
      { $set: { status: 'failed', error: toPlainError(err), finishedAt: new Date() } },
      { runValidators: true },
    );
  } catch (markErr) {
    const reason = `${markErr?.name ?? 'Error'}: ${hideCredentials(markErr?.message ?? String(markErr))}`;
    console.error(`run ${runId}: could not mark the run failed: ${reason}`);
  }
}

export async function startRun(workflowId, input, { queue } = {}) {
  if (!isObjectIdHex(workflowId)) throw new NotFoundError('workflow not found');
  const workflow = await Workflow.findById(workflowId).lean();
  if (!workflow) throw new NotFoundError('workflow not found');

  const runInput = input === undefined ? null : input;
  const inputProblems = checkJsonData(runInput, { label: 'input' });
  if (inputProblems.length > 0) throw new BadRequestError('invalid run input', inputProblems);

  const snapshot = { nodes: workflow.nodes, edges: workflow.edges };
  const errors = validateWorkflow(snapshot);
  if (errors.length > 0) throw new BadRequestError('workflow is no longer valid', errors);
  const { graph, triggerId } = prepareWorkflow(snapshot);

  const run = await Run.create({ workflowId, snapshot, input: runInput, startedAt: new Date() });

  try {
    await NodeRun.insertMany(snapshot.nodes.map((node) => ({ runId: run._id, nodeId: node.id, state: 'pending' })));
  } catch (err) {
    await markRunFailed(run._id, err);
    throw err;
  }

  let claimed;
  try {
    claimed = await claimAndEnqueue(queue, run._id, graph.nodes.get(triggerId));
  } catch (err) {
    await markRunFailed(run._id, err);
    throw new ServiceUnavailableError('could not queue the run, try again later', { cause: err });
  }
  if (!claimed) {
    const err = new Error(`run ${run._id}: the trigger node "${triggerId}" could not be claimed`);
    await markRunFailed(run._id, err);
    throw err;
  }

  return { run: run.toObject() };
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
