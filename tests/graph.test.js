import { describe, it, expect } from 'vitest';
import { buildGraph, validateGraph, GraphValidationError } from '../shared/graph.js';


const node = (id, type = 'transform') => ({ id, type });
const edge = (source, target) => ({ source, target });


const toObj = (map) => Object.fromEntries(map);

describe('buildGraph: building the lookup tables', () => {
  it('builds a chain A -> B -> C', () => {
    const g = buildGraph({
      nodes: [node('A', 'manual'), node('B'), node('C')],
      edges: [edge('A', 'B'), edge('B', 'C')],
    });

    expect(toObj(g.children)).toEqual({ A: ['B'], B: ['C'], C: [] });
    expect(toObj(g.parents)).toEqual({ A: [], B: ['A'], C: ['B'] });
    expect(toObj(g.inDegree)).toEqual({ A: 0, B: 1, C: 1 });
    expect(g.nodes.get('A')).toEqual({ id: 'A', type: 'manual' });
  });

  it('builds a diamond: D has in-degree 2 and parents [B, C]', () => {
    const g = buildGraph({
      nodes: [node('A', 'manual'), node('B'), node('C'), node('D', 'merge')],
      edges: [edge('A', 'B'), edge('A', 'C'), edge('B', 'D'), edge('C', 'D')],
    });

    expect(g.inDegree.get('D')).toBe(2);
    expect(g.parents.get('D')).toEqual(['B', 'C']);
    expect(g.children.get('A')).toEqual(['B', 'C']);
  });

  it('builds a single node with no edges', () => {
    const g = buildGraph({ nodes: [node('A', 'manual')], edges: [] });

    expect(g.nodes.size).toBe(1);
    expect(g.inDegree.get('A')).toBe(0);
    expect(g.children.get('A')).toEqual([]);
    expect(g.parents.get('A')).toEqual([]);
  });

  it('builds a disconnected graph (two separate chains)', () => {
    const g = buildGraph({
      nodes: [node('A'), node('B'), node('X'), node('Y')],
      edges: [edge('A', 'B'), edge('X', 'Y')],
    });

    expect(toObj(g.children)).toEqual({ A: ['B'], B: [], X: ['Y'], Y: [] });
    expect(toObj(g.inDegree)).toEqual({ A: 0, B: 1, X: 0, Y: 1 });
  });

  it('works with ids like "__proto__" and "constructor" (why we use Map)', () => {
    const g = buildGraph({
      nodes: [node('__proto__'), node('constructor')],
      edges: [edge('__proto__', 'constructor')],
    });

    expect(g.nodes.size).toBe(2);
    expect(g.children.get('__proto__')).toEqual(['constructor']);
    expect(g.parents.get('constructor')).toEqual(['__proto__']);
    expect(g.inDegree.get('constructor')).toBe(1);
  });
});

describe('validateGraph: bad top-level input does not crash', () => {
  it.each([
    { label: 'null', value: null },
    { label: 'undefined', value: undefined },
    { label: 'an array', value: [] },
    { label: 'a string', value: 'hello' },
  ])('rejects $label as the graph', ({ label, value }) => {
    const errors = validateGraph(value);
    expect(errors).toEqual([
      `graph: must be an object with "nodes" and "edges" arrays (got ${label === 'a string' ? 'string' : label})`,
    ]);
  });

  it('rejects {} with errors for both nodes and edges', () => {
    expect(validateGraph({})).toEqual([
      'nodes: must be an array (got undefined)',
      'edges: must be an array (got undefined)',
    ]);
  });

  it('buildGraph(null) throws GraphValidationError, not TypeError', () => {
    expect(() => buildGraph(null)).toThrow(GraphValidationError);
  });

  it('rejects nodes that is not an array, and skips edge existence checks safely', () => {
    const errors = validateGraph({ nodes: 'oops', edges: [edge('A', 'B')] });
   
    expect(errors).toEqual(['nodes: must be an array (got string)']);
  });

  it('rejects edges that is not an array', () => {
    const errors = validateGraph({ nodes: [node('A')], edges: { A: 'B' } });
    expect(errors).toEqual(['edges: must be an array (got object)']);
  });

  it('rejects null entries inside nodes and edges', () => {
    const errors = validateGraph({ nodes: [null], edges: [null] });
    expect(errors).toEqual([
      'nodes[0]: must be an object (got null)',
      'edges[0]: must be an object (got null)',
    ]);
  });
});

describe('validateGraph: node and edge rules', () => {
  it('rejects a node with a missing or empty id or type', () => {
    const errors = validateGraph({
      nodes: [{ type: 'manual' }, { id: '', type: 'manual' }, { id: 'C' }, { id: 'D', type: '' }],
      edges: [],
    });
    expect(errors).toEqual([
      'nodes[0]: "id" must be a non-empty string',
      'nodes[1]: "id" must be a non-empty string',
      'nodes[2]: "type" must be a non-empty string',
      'nodes[3]: "type" must be a non-empty string',
    ]);
  });

  it('rejects duplicate node ids', () => {
    const errors = validateGraph({ nodes: [node('A'), node('B'), node('A')], edges: [] });
    expect(errors).toEqual(['nodes[2]: duplicate id "A"']);
  });

  it('rejects an edge whose source or target is not a string', () => {
    const errors = validateGraph({ nodes: [node('A')], edges: [{ source: 5, target: 'A' }] });
    expect(errors).toEqual(['edges[0]: "source" must be a string']);
  });

  it('rejects an edge pointing to a node that does not exist, naming edges[i]', () => {
    const errors = validateGraph({
      nodes: [node('A'), node('B')],
      edges: [edge('A', 'B'), edge('B', 'A'), edge('A', 'X'), edge('Y', 'B')],
    });
    expect(errors).toEqual([
      'edges[2]: target "X" does not exist',
      'edges[3]: source "Y" does not exist',
    ]);
  });

  it('rejects a duplicate edge', () => {
    const errors = validateGraph({
      nodes: [node('A'), node('B')],
      edges: [edge('A', 'B'), edge('A', 'B')],
    });
    expect(errors).toEqual(['edges[1]: duplicate edge "A" -> "B"']);
  });

  it('does not report a false duplicate for ids that contain "->"', () => {
    
    const errors = validateGraph({
      nodes: [node('A->'), node('B'), node('A'), node('>B')],
      edges: [edge('A->', 'B'), edge('A', '>B')],
    });
    expect(errors).toEqual([]);
  });

  it('reports several problems at once', () => {
    const errors = validateGraph({
      nodes: [node('A'), node('A'), { id: 'B' }],
      edges: [edge('A', 'Z')],
    });
    expect(errors).toEqual([
      'nodes[1]: duplicate id "A"',
      'nodes[2]: "type" must be a non-empty string',
      'edges[0]: target "Z" does not exist',
    ]);
  });

  it('returns an empty list for a valid graph', () => {
    expect(validateGraph({ nodes: [node('A')], edges: [] })).toEqual([]);
  });
});

describe('buildGraph: error type, no mutation, order', () => {
  it('throws a real GraphValidationError with .name and .errors', () => {
    let caught;
    try {
      buildGraph({ nodes: [node('A')], edges: [edge('A', 'X')] });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(GraphValidationError);
    expect(caught).toBeInstanceOf(Error);
    expect(caught.name).toBe('GraphValidationError');
    expect(caught.errors).toEqual(['edges[0]: target "X" does not exist']);
  });

  it('does not change the input JSON', () => {
    const input = {
      nodes: [node('A', 'manual'), node('B'), node('C')],
      edges: [edge('A', 'B'), edge('A', 'C')],
    };
    const before = structuredClone(input);

    buildGraph(input);

    expect(input).toEqual(before);
  });

  it('keeps children and parents in the same order as the edges', () => {
    const g = buildGraph({
      nodes: [node('A'), node('B'), node('C'), node('D')],
     
      edges: [edge('A', 'D'), edge('A', 'B'), edge('C', 'D'), edge('A', 'C'), edge('B', 'D')],
    });

    expect(g.children.get('A')).toEqual(['D', 'B', 'C']);
    expect(g.parents.get('D')).toEqual(['A', 'C', 'B']);
  });
});

describe('edge branch labels (Milestone 4)', () => {
  const branchEdge = (source, target, branch) => ({ source, target, branch });

  it('accepts an edge whose "branch" is a non-empty string', () => {
    const errors = validateGraph({
      nodes: [node('C'), node('T'), node('F')],
      edges: [branchEdge('C', 'T', 'true'), branchEdge('C', 'F', 'false')],
    });
    expect(errors).toEqual([]);
  });

  it('rejects a "branch" that is empty or not a string', () => {
    const errors = validateGraph({
      nodes: [node('C'), node('T'), node('F')],
      edges: [branchEdge('C', 'T', ''), branchEdge('C', 'F', 1)],
    });
    expect(errors).toEqual([
      'edges[0]: "branch" must be a non-empty string',
      'edges[1]: "branch" must be a non-empty string',
    ]);
  });

  it('builds incomingEdges with branch null when the edge has no label', () => {
    const g = buildGraph({
      nodes: [node('M', 'manual'), node('C'), node('T'), node('J')],
      edges: [edge('M', 'C'), branchEdge('C', 'T', 'true'), edge('T', 'J'), branchEdge('C', 'J', 'false')],
    });
    expect(toObj(g.incomingEdges)).toEqual({
      M: [],
      C: [{ source: 'M', branch: null }],
      T: [{ source: 'C', branch: 'true' }],
      J: [
        { source: 'T', branch: null },
        { source: 'C', branch: 'false' },
      ],
    });
  });

  it('rejects both branches into the same node as a duplicate edge', () => {
    const errors = validateGraph({
      nodes: [node('C'), node('X')],
      edges: [branchEdge('C', 'X', 'true'), branchEdge('C', 'X', 'false')],
    });
    expect(errors).toEqual(['edges[1]: duplicate edge "C" -> "X"']);
  });
});
