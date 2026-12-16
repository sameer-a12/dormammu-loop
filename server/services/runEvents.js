import { Run } from '../models/run.js';
import { NodeRun } from '../models/nodeRun.js';
import { buildGraph } from '../../shared/graph.js';
import { topologicalSort } from '../../shared/topologicalSort.js';
import { NodeState } from '../../shared/nodeStates.js';
import { isObjectIdHex } from '../errors.js';

const RUN_FIELDS = Object.freeze({
  _id: 1,
  workflowId: 1,
  status: 1,
  trigger: 1,
  error: 1,
  startedAt: 1,
  finishedAt: 1,
  logs: 1,
  logCount: 1,
  'snapshot.nodes.id': 1,
  'snapshot.nodes.type': 1,
  'snapshot.edges.source': 1,
  'snapshot.edges.target': 1,
});

const NODE_FIELDS = Object.freeze({
  _id: 0,
  nodeId: 1,
  state: 1,
  branch: 1,
  attempts: 1,
  recoveries: 1,
  queuedAt: 1,
  startedAt: 1,
  finishedAt: 1,
  error: 1,
  lastError: 1,
  logs: 1,
  logCount: 1,
});

const NODE_CHANGE_FIELDS = Object.freeze([
  'state',
  'branch',
  'attempts',
  'recoveries',
  'queuedAt',
  'startedAt',
  'finishedAt',
  'error',
  'lastError',
]);

const RUN_CHANGE_FIELDS = Object.freeze(['status', 'error', 'finishedAt']);

function pendingNode(nodeId, type) {
  return {
    nodeId,
    type,
    state: NodeState.PENDING,
    branch: null,
    attempts: 0,
    recoveries: 0,
    queuedAt: null,
    startedAt: null,
    finishedAt: null,
    error: null,
    lastError: null,
    logs: [],
    logCount: 0,
  };
}

export async function readRunState(runId) {
  const id = String(runId);
  if (!isObjectIdHex(id)) return null;

  const run = await Run.findById(id).select(RUN_FIELDS).lean();
  if (!run) return null;
  const docs = await NodeRun.find({ runId: id }).select(NODE_FIELDS).lean();

  const { _id, workflowId, snapshot, logs, logCount, ...runFields } = run;
  const types = new Map(snapshot.nodes.map((node) => [node.id, node.type]));
  const order = topologicalSort(buildGraph(snapshot));
  const byNodeId = new Map(docs.map((doc) => [doc.nodeId, doc]));

  const nodes = order.map((nodeId) => {
    const doc = byNodeId.get(nodeId);
    if (!doc) return pendingNode(nodeId, types.get(nodeId));
    return { ...doc, type: types.get(nodeId), logs: doc.logs ?? [], logCount: doc.logCount ?? 0 };
  });

  return {
    run: { id: String(_id), workflowId: String(workflowId), ...runFields, logs: logs ?? [], logCount: logCount ?? 0 },
    nodes,
  };
}

function sameValue(a, b) {
  if (a == null || b == null) return a == null && b == null;
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  if (typeof a === 'object' && typeof b === 'object') {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && sameValue(a[key], b[key]));
  }
  return a === b;
}

function newLines(previous, current) {
  const written = current.logCount - previous.logCount;
  if (written <= 0) return { logs: [], skipped: 0 };
  const sent = Math.min(written, current.logs.length);
  return { logs: current.logs.slice(current.logs.length - sent), skipped: written - sent };
}

function changeData(previous, current, fields) {
  const changes = {};
  for (const field of fields) {
    if (!sameValue(previous[field], current[field])) changes[field] = current[field] ?? null;
  }
  const { logs, skipped } = newLines(previous, current);
  if (Object.keys(changes).length === 0 && logs.length === 0 && skipped === 0) return null;
  const data = { changes, logs };
  if (skipped > 0) data.skippedLogs = skipped;
  return data;
}

function endEvent(state) {
  return { event: 'end', data: { status: state.run.status } };
}

function isFinished(state) {
  return state.run.status !== 'running';
}

export function diffRunState(previous, current) {
  const events = [];
  const before = new Map(previous.nodes.map((node) => [node.nodeId, node]));

  for (const node of current.nodes) {
    const old = before.get(node.nodeId) ?? pendingNode(node.nodeId, node.type);
    const data = changeData(old, node, NODE_CHANGE_FIELDS);
    if (data) events.push({ event: 'node', data: { nodeId: node.nodeId, ...data } });
  }

  const runData = changeData(previous.run, current.run, RUN_CHANGE_FIELDS);
  if (runData) events.push({ event: 'run', data: runData });
  if (isFinished(current)) events.push(endEvent(current));
  return events;
}

function withSkipped(doc) {
  const skipped = doc.logCount - doc.logs.length;
  return skipped > 0 ? { ...doc, skippedLogs: skipped } : doc;
}

export function openingEvents(state) {
  const events = [{ event: 'snapshot', data: { run: withSkipped(state.run), nodes: state.nodes.map(withSkipped) } }];
  if (isFinished(state)) events.push(endEvent(state));
  return events;
}
