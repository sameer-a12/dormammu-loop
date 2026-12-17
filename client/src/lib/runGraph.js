import { FLOW_NODE_TYPE, toFlowEdge } from './flowGraph.js';
import { withLayout } from './layout.js';
import { nodeBadges } from './runState.js';

export const SELECTED_RUN_NODE_CLASS = 'run-node--selected';

export function runDisplayNodes(baseNodes, runState, meta, selectedId) {
  const states = new Map((runState.run === null ? [] : runState.nodes).map((node) => [node.nodeId, node]));
  return baseNodes.map((node) => {
    const state = states.get(node.id);
    const display = { ...node, data: { ...node.data, run: state ? nodeBadges(state, meta.get(node.id)) : null } };
    if (node.id === selectedId) display.className = SELECTED_RUN_NODE_CLASS;
    return display;
  });
}

export function runGraph(run) {
  const snapshotNodes = run?.snapshot?.nodes ?? [];
  const snapshotEdges = run?.snapshot?.edges ?? [];

  const nodes = snapshotNodes.map((node) => {
    const data = { nodeType: node.type };
    if (typeof node.description === 'string') data.description = node.description;
    const flowNode = { id: node.id, type: FLOW_NODE_TYPE, data };
    if (node.position) flowNode.position = { x: node.position.x, y: node.position.y };
    return flowNode;
  });
  const edges = snapshotEdges.map((edge) => toFlowEdge({ source: edge.source, target: edge.target, branch: edge.branch }));

  const meta = new Map();
  for (const node of snapshotNodes) {
    if (node.type === 'delay' && Number.isInteger(node.config?.ms)) meta.set(node.id, { delayMs: node.config.ms });
  }

  return { nodes: withLayout(nodes, edges), edges, meta };
}

export function payloadsOf(response) {
  const nodes = new Map(
    (response?.nodeRuns ?? []).map((nodeRun) => [nodeRun.nodeId, { input: nodeRun.input ?? null, output: nodeRun.output ?? null }]),
  );
  return { input: response?.run?.input ?? null, nodes };
}
