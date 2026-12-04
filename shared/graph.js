
export class GraphValidationError extends Error {
  constructor(errors) {
    super(`Invalid workflow graph (${errors.length} problem(s)):\n- ${errors.join('\n- ')}`);
    this.name = 'GraphValidationError';
    this.errors = errors;
  }
}


function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function describeValue(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  return typeof value;
}


export function validateGraph(graph) {
  const errors = [];


  if (!isPlainObject(graph)) {
    errors.push(
      `graph: must be an object with "nodes" and "edges" arrays (got ${describeValue(graph)})`,
    );
    return errors;
  }

 
  const nodesOk = Array.isArray(graph.nodes);
  const edgesOk = Array.isArray(graph.edges);
  if (!nodesOk) errors.push(`nodes: must be an array (got ${describeValue(graph.nodes)})`);
  if (!edgesOk) errors.push(`edges: must be an array (got ${describeValue(graph.edges)})`);

  const nodeIds = new Set();
  if (nodesOk) {
    graph.nodes.forEach((node, i) => {
      if (!isPlainObject(node)) {
        errors.push(`nodes[${i}]: must be an object (got ${describeValue(node)})`);
        return;
      }
      if (!isNonEmptyString(node.id)) {
        errors.push(`nodes[${i}]: "id" must be a non-empty string`);
      } else if (nodeIds.has(node.id)) {
        errors.push(`nodes[${i}]: duplicate id "${node.id}"`);
      } else {
        nodeIds.add(node.id);
      }
      if (!isNonEmptyString(node.type)) {
        errors.push(`nodes[${i}]: "type" must be a non-empty string`);
      }
    });
  }


  if (edgesOk) {
    
    const seenEdges = new Map();

    graph.edges.forEach((edge, i) => {
      if (!isPlainObject(edge)) {
        errors.push(`edges[${i}]: must be an object (got ${describeValue(edge)})`);
        return;
      }

      const sourceOk = typeof edge.source === 'string';
      const targetOk = typeof edge.target === 'string';
      if (!sourceOk) errors.push(`edges[${i}]: "source" must be a string`);
      if (!targetOk) errors.push(`edges[${i}]: "target" must be a string`);
      if (edge.branch !== undefined && !isNonEmptyString(edge.branch)) {
        errors.push(`edges[${i}]: "branch" must be a non-empty string`);
      }

      if (nodesOk) {
        if (sourceOk && !nodeIds.has(edge.source)) {
          errors.push(`edges[${i}]: source "${edge.source}" does not exist`);
        }
        if (targetOk && !nodeIds.has(edge.target)) {
          errors.push(`edges[${i}]: target "${edge.target}" does not exist`);
        }
      }

      if (sourceOk && targetOk) {
        let targets = seenEdges.get(edge.source);
        if (!targets) {
          targets = new Set();
          seenEdges.set(edge.source, targets);
        }
        if (targets.has(edge.target)) {
          errors.push(`edges[${i}]: duplicate edge "${edge.source}" -> "${edge.target}"`);
        } else {
          targets.add(edge.target);
        }
      }
    });
  }

  return errors;
}

export function buildGraph(graph) {
  const errors = validateGraph(graph);
  if (errors.length > 0) {
    throw new GraphValidationError(errors);
  }

  
  const nodes = new Map();
  const children = new Map();
  const parents = new Map();
  const inDegree = new Map();
  const incomingEdges = new Map();


  for (const node of graph.nodes) {
    nodes.set(node.id, node);
    children.set(node.id, []);
    parents.set(node.id, []);
    inDegree.set(node.id, 0);
    incomingEdges.set(node.id, []);
  }

  for (const { source, target, branch } of graph.edges) {
    children.get(source).push(target);
    parents.get(target).push(source);
    inDegree.set(target, inDegree.get(target) + 1);
    incomingEdges.get(target).push({ source, branch: branch ?? null });
  }

  return { nodes, children, parents, inDegree, incomingEdges };
}
