import { buildGraph, GraphValidationError } from '../../../shared/graph.js';
import { topologicalSort, CycleError } from '../../../shared/topologicalSort.js';
import { checkNodeId } from '../../../shared/jsonData.js';
import { FLOW_NODE_TYPE, edgeId, toFlow, toFlowEdge, toWorkflow } from './flowGraph.js';
import { parseJsonObject } from './jsonText.js';
import { withLayout } from './layout.js';
import { branchHandlesOf, defaultConfig, isTriggerType } from './nodeCatalog.js';

export const NEW_WORKFLOW_NAME = 'Untitled workflow';

function quoteList(values) {
  return values.map((value) => `"${value}"`).join(' or ');
}

export function canConnect({ source, target, sourceHandle }, nodes, edges) {
  if (!source || !target) return { ok: false, reason: 'pick a source and a target' };
  if (source === target) return { ok: false, reason: 'a node cannot connect to itself' };

  const sourceNode = nodes.find((node) => node.id === source);
  const targetNode = nodes.find((node) => node.id === target);
  if (!sourceNode || !targetNode) return { ok: false, reason: 'unknown node' };

  if (isTriggerType(targetNode.data.nodeType)) {
    return { ok: false, reason: `"${target}" is a trigger and cannot have parents` };
  }
  const branches = branchHandlesOf(sourceNode.data.nodeType);
  if (branches !== null && !branches.includes(sourceHandle)) {
    return { ok: false, reason: `connect from the ${quoteList(branches)} handle of "${source}"` };
  }
  if (edges.some((edge) => edge.source === source && edge.target === target)) {
    return { ok: false, reason: `"${source}" is already connected to "${target}"` };
  }
  return { ok: true, reason: null };
}

export function connectionToEdge({ source, target, sourceHandle }, nodes) {
  const sourceNode = nodes.find((node) => node.id === source);
  const branching = sourceNode && branchHandlesOf(sourceNode.data.nodeType) !== null;
  return toFlowEdge({ source, target, branch: branching ? sourceHandle : undefined });
}

export function newNodeId(type, nodes) {
  const taken = new Set(nodes.map((node) => node.id));
  let n = 1;
  while (taken.has(`${type}_${n}`)) n += 1;
  return `${type}_${n}`;
}

export function newNode(type, position, nodes, options) {
  return {
    id: newNodeId(type, nodes),
    type: FLOW_NODE_TYPE,
    position: { x: position.x, y: position.y },
    data: { nodeType: type, config: defaultConfig(type, options) },
  };
}

export function findCycle(nodeIds, edges) {
  let graph;
  try {
    graph = buildGraph({
      nodes: nodeIds.map((id) => ({ id, type: 'node' })),
      edges: edges.map(({ source, target }) => ({ source, target })),
    });
  } catch (err) {
    if (err instanceof GraphValidationError) return [];
    throw err;
  }
  try {
    topologicalSort(graph);
    return [];
  } catch (err) {
    if (err instanceof CycleError) return err.cycle.slice(0, -1);
    throw err;
  }
}

export function workflowBody({ name, description, nodes, edges }) {
  const body = { name };
  if (description !== undefined && description !== null) body.description = description;
  const { nodes: workflowNodes, edges: workflowEdges } = toWorkflow(nodes, edges);
  body.nodes = workflowNodes;
  body.edges = workflowEdges;
  return body;
}

export function isDirty(baseline, current) {
  return JSON.stringify(baseline) !== JSON.stringify(current);
}

export function renameNode(nodes, edges, oldId, newId) {
  const unchanged = (reason) => ({ ok: reason === null, reason, nodes, edges });
  if (!nodes.some((node) => node.id === oldId)) return unchanged(`unknown node "${oldId}"`);
  if (newId === oldId) return unchanged(null);
  const problem = checkNodeId(newId);
  if (problem !== null) return unchanged(`id ${problem}`);
  if (nodes.some((node) => node.id === newId)) return unchanged(`"${newId}" is already used by another node`);

  const rename = (id) => (id === oldId ? newId : id);
  return {
    ok: true,
    reason: null,
    nodes: nodes.map((node) => (node.id === oldId ? { ...node, id: newId } : node)),
    edges: edges.map((edge) => {
      if (edge.source !== oldId && edge.target !== oldId) return edge;
      const source = rename(edge.source);
      const target = rename(edge.target);
      return { ...edge, id: edgeId(source, target), source, target };
    }),
  };
}

export function parseConfigText(text) {
  return parseJsonObject(text, 'config');
}

export function configText(config) {
  return JSON.stringify(config ?? {}, null, 2);
}

export function setNodeConfig(nodes, id, config) {
  return nodes.map((node) => (node.id === id ? { ...node, data: { ...node.data, config } } : node));
}

export function setNodeDescription(nodes, id, text) {
  return nodes.map((node) => {
    if (node.id !== id) return node;
    const { description, ...data } = node.data;
    return { ...node, data: text === '' ? data : { ...data, description: text } };
  });
}

export function setDraft(drafts, id, draft) {
  const next = new Map(drafts);
  if (draft === null) next.delete(id);
  else next.set(id, draft);
  return next;
}

export function renameDraft(drafts, oldId, newId) {
  if (oldId === newId || !drafts.has(oldId)) return drafts;
  const next = new Map(drafts);
  next.set(newId, next.get(oldId));
  next.delete(oldId);
  return next;
}

export function withoutDrafts(drafts, ids) {
  if (!ids.some((id) => drafts.has(id))) return drafts;
  const next = new Map(drafts);
  for (const id of ids) next.delete(id);
  return next;
}

export function removedNodeIds(changes) {
  return changes.filter((change) => change.type === 'remove').map((change) => change.id);
}

export function draftProblems(drafts, nodes) {
  return nodes
    .filter((node) => drafts.has(node.id))
    .map((node) => ({ nodeId: node.id, errors: drafts.get(node.id).errors }));
}

export function editorStatus({ baseline, current, drafts, nodes }) {
  const problems = draftProblems(drafts, nodes);
  const ids = problems.map((problem) => `"${problem.nodeId}"`).join(', ');
  return {
    dirty: problems.length > 0 || isDirty(baseline, current),
    blockedReason: problems.length === 0 ? null : `fix the config JSON of ${ids} before saving`,
  };
}

export function openWorkflow(workflow) {
  const flow = toFlow(workflow ?? { nodes: [], edges: [] });
  const nodes = withLayout(flow.nodes, flow.edges);
  const name = workflow?.name ?? NEW_WORKFLOW_NAME;
  const description = workflow?.description;
  return {
    id: workflow?.id ?? null,
    name,
    description,
    nodes,
    edges: flow.edges,
    baseline: workflowBody({ name, description, nodes, edges: flow.edges }),
  };
}
