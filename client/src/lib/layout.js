import { buildGraph } from '../../../shared/graph.js';
import { topologicalSort, CycleError } from '../../../shared/topologicalSort.js';

export const COLUMN_WIDTH = 260;
export const ROW_HEIGHT = 120;

function graphOf(nodes, edges) {
  return buildGraph({
    nodes: nodes.map((node) => ({ id: node.id, type: 'node' })),
    edges: edges.map((edge) => ({ source: edge.source, target: edge.target })),
  });
}

function sortForLayout(nodes, edges) {
  const graph = graphOf(nodes, edges);
  try {
    return { graph, order: topologicalSort(graph), stuck: [] };
  } catch (err) {
    if (!(err instanceof CycleError)) throw err;
    const stuck = new Set(err.stuckNodes);
    const freeNodes = nodes.filter((node) => !stuck.has(node.id));
    const freeEdges = edges.filter((edge) => !stuck.has(edge.source) && !stuck.has(edge.target));
    return { graph, order: topologicalSort(graphOf(freeNodes, freeEdges)), stuck: err.stuckNodes };
  }
}

export function withLayout(nodes, edges) {
  if (nodes.every((node) => node.position)) return nodes;

  const { graph, order, stuck } = sortForLayout(nodes, edges);
  const depth = new Map();
  for (const id of order) {
    const parentDepths = graph.parents.get(id).map((parent) => depth.get(parent));
    depth.set(id, parentDepths.length === 0 ? 0 : Math.max(...parentDepths) + 1);
  }
  const lastColumn = order.length === 0 ? -1 : Math.max(...depth.values());
  for (const id of stuck) depth.set(id, lastColumn + 1);

  const needsPosition = new Set(nodes.filter((node) => !node.position).map((node) => node.id));
  const rowsUsed = new Map();
  const placed = new Map();
  for (const id of [...order, ...stuck]) {
    if (!needsPosition.has(id)) continue;
    const column = depth.get(id);
    const row = rowsUsed.get(column) ?? 0;
    rowsUsed.set(column, row + 1);
    placed.set(id, { x: column * COLUMN_WIDTH, y: row * ROW_HEIGHT });
  }

  return nodes.map((node) => (node.position ? node : { ...node, position: placed.get(node.id) }));
}
