export const FLOW_NODE_TYPE = 'workflowNode';

export function edgeId(source, target) {
  return `${source}->${target}`;
}

export function toFlowEdge({ source, target, branch }) {
  const flowEdge = { id: edgeId(source, target), source, target };
  if (branch !== undefined && branch !== null) {
    flowEdge.sourceHandle = branch;
    flowEdge.label = branch;
  }
  return flowEdge;
}

export function toFlow(workflow) {
  const nodes = (workflow?.nodes ?? []).map((node) => {
    const data = { nodeType: node.type, config: node.config ?? {} };
    if (node.description !== undefined) data.description = node.description;
    const flowNode = { id: node.id, type: FLOW_NODE_TYPE, data };
    if (node.position) flowNode.position = { x: node.position.x, y: node.position.y };
    return flowNode;
  });

  const edges = (workflow?.edges ?? []).map(toFlowEdge);

  return { nodes, edges };
}

export function toWorkflow(flowNodes, flowEdges) {
  const nodes = flowNodes.map((flowNode) => {
    const node = {
      id: flowNode.id,
      type: flowNode.data.nodeType,
      config: flowNode.data.config ?? {},
    };
    if (flowNode.data.description !== undefined) node.description = flowNode.data.description;
    if (flowNode.position) node.position = { x: flowNode.position.x, y: flowNode.position.y };
    return node;
  });

  const edges = flowEdges.map((flowEdge) => {
    const edge = { source: flowEdge.source, target: flowEdge.target };
    if (flowEdge.sourceHandle !== undefined && flowEdge.sourceHandle !== null) {
      edge.branch = flowEdge.sourceHandle;
    }
    return edge;
  });

  return { nodes, edges };
}
