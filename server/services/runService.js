import { Workflow } from '../models/workflow.js';
import { Run, RUN_TRIGGERS } from '../models/run.js';
import { NodeRun } from '../models/nodeRun.js';
import { logEntry, errorText, pushLog } from '../models/logEntry.js';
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
  const finishedAt = new Date();
  try {
    await Run.updateOne(
      { _id: runId, status: 'running' },
      pushLog(
        { $set: { status: 'failed', error: toPlainError(err), finishedAt } },
        logEntry('error', `run failed: ${errorText(err)}`, { at: finishedAt }),
      ),
      { runValidators: true },
    );
  } catch (markErr) {
    const reason = `${markErr?.name ?? 'Error'}: ${hideCredentials(markErr?.message ?? String(markErr))}`;
    console.error(`run ${runId}: could not mark the run failed: ${reason}`);
  }
}

function isTriggerKeyDuplicate(err) {
  return err?.code === 11000 && Object.hasOwn(err.keyPattern ?? {}, 'triggerKey');
}

function checkTriggerOptions(trigger, triggerKey) {
  if (!RUN_TRIGGERS.includes(trigger)) {
    throw new TypeError(`startRun: trigger must be one of ${RUN_TRIGGERS.join(', ')}`);
  }
  if (triggerKey !== undefined && (typeof triggerKey !== 'string' || triggerKey.length === 0)) {
    throw new TypeError('startRun: triggerKey must be a non-empty string when given');
  }
}

async function createRun(fields, triggerKey) {
  if (triggerKey === undefined) return { run: (await Run.create(fields)).toObject(), created: true };
  try {
    return { run: (await Run.create({ ...fields, triggerKey })).toObject(), created: true };
  } catch (err) {
    if (!isTriggerKeyDuplicate(err)) throw err;
    const existing = await Run.findOne({ triggerKey }).lean();
    if (!existing) throw err;
    return { run: existing, created: false };
  }
}

export async function startRun(workflowId, input, { queue, trigger = 'manual', triggerKey } = {}) {
  checkTriggerOptions(trigger, triggerKey);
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

  const startedAt = new Date();
  const { run, created } = await createRun(
    {
      workflowId,
      snapshot,
      input: runInput,
      trigger,
      startedAt,
      logs: [logEntry('info', `run started (trigger: ${trigger})`, { at: startedAt })],
      logCount: 1,
    },
    triggerKey,
  );
  if (!created) return { run, created };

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

  return { run, created };
}


export async function listRuns(workflowId) {
  if (!isObjectIdHex(workflowId)) throw new NotFoundError('workflow not found');
  if (!(await Workflow.exists({ _id: workflowId }))) throw new NotFoundError('workflow not found');

  return Run.find({ workflowId })
    .sort({ createdAt: -1 })
    .limit(RUN_HISTORY_LIMIT)
    .select('status trigger error startedAt finishedAt createdAt')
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
