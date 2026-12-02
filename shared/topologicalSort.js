

import { GraphValidationError } from './graph.js';
export class CycleError extends GraphValidationError {
  constructor(cycle, stuckNodes) {
    const path = cycle.map((id) => `"${id}"`).join(' -> ');
    super([`graph: contains a cycle: ${path}`]);
    this.name = 'CycleError';
    this.cycle = cycle; 
    this.stuckNodes = stuckNodes;
  }
}

export function topologicalSort(graph) {
  const { nodes, children, parents, inDegree } = graph;
  const remaining = new Map(inDegree);
  const queue = [];
  for (const id of nodes.keys()) {
    if (remaining.get(id) === 0) queue.push(id);
  }
  const order = [];
  let head = 0;
  while (head < queue.length) {
    const id = queue[head];
    head += 1;
    order.push(id);
    for (const child of children.get(id)) {
      const left = remaining.get(child) - 1;
      remaining.set(child, left);
      if (left === 0) queue.push(child); 
    }
  }

  if (order.length === nodes.size) return order;
  const placed = new Set(order);
  const stuckNodes = [...nodes.keys()].filter((id) => !placed.has(id));
  throw new CycleError(findCycle(stuckNodes, parents), stuckNodes);
}

function findCycle(stuckNodes, parents) {
  const stuck = new Set(stuckNodes);
  const walk = [];
  const positionInWalk = new Map(); 

  let current = stuckNodes[0];
  while (!positionInWalk.has(current)) {
    positionInWalk.set(current, walk.length);
    walk.push(current);
    current = parents.get(current).find((parent) => stuck.has(parent));
  }
  const loop = walk.slice(positionInWalk.get(current));
  return [loop[0], ...loop.slice(1).reverse(), loop[0]];
}
