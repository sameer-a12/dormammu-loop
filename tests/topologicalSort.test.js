import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildGraph, GraphValidationError } from '../shared/graph.js';
import { topologicalSort, CycleError } from '../shared/topologicalSort.js';

const node = (id, type = 'transform') => ({ id, type });
const edge = (source, target) => ({ source, target });
const sort = (json) => topologicalSort(buildGraph(json));


function catchError(json) {
  try {
    sort(json);
  } catch (err) {
    return err;
  }
  throw new Error('expected topologicalSort to throw, but it did not');
}

function expectValidOrder(json, order) {
  expect([...order].sort()).toEqual(json.nodes.map((n) => n.id).sort());
  const position = new Map(order.map((id, i) => [id, i]));
  for (const { source, target } of json.edges) {
    expect(position.get(source)).toBeLessThan(position.get(target));
  }
}


function expectRealCycle(json, cycle) {
  expect(cycle[0]).toBe(cycle[cycle.length - 1]);
  for (let i = 0; i < cycle.length - 1; i += 1) {
    const exists = json.edges.some((e) => e.source === cycle[i] && e.target === cycle[i + 1]);
    expect(exists).toBe(true);
  }
}

describe('topologicalSort: valid graphs', () => {
  it('sorts a chain A -> B -> C', () => {
    const json = { nodes: [node('A'), node('B'), node('C')], edges: [edge('A', 'B'), edge('B', 'C')] };
    expect(sort(json)).toEqual(['A', 'B', 'C']);
  });

  it('sorts a diamond A -> (B, C) -> D', () => {
    const json = {
      nodes: [node('A'), node('B'), node('C'), node('D')],
      edges: [edge('A', 'B'), edge('A', 'C'), edge('B', 'D'), edge('C', 'D')],
    };
    expect(sort(json)).toEqual(['A', 'B', 'C', 'D']);
  });

  it('sorts a single node', () => {
    expect(sort({ nodes: [node('A')], edges: [] })).toEqual(['A']);
  });

  it('includes every node of a disconnected graph', () => {
    const json = {
      nodes: [node('A'), node('B'), node('X'), node('Y')],
      edges: [edge('A', 'B'), edge('X', 'Y')],
    };
    const order = sort(json);
    expect(order).toEqual(['A', 'X', 'B', 'Y']);
    expectValidOrder(json, order);
  });

  it('puts every parent before its children on a larger graph', () => {
   
    const json = {
      nodes: [node('D'), node('E'), node('C'), node('M'), node('B'), node('A'), node('F')],
      edges: [
        edge('M', 'A'),
        edge('M', 'B'),
        edge('A', 'C'),
        edge('B', 'C'),
        edge('C', 'D'),
        edge('B', 'E'),
        edge('E', 'D'),
        edge('F', 'D'),
      ],
    };
    expectValidOrder(json, sort(json));
  });

  it('gives the same order every time', () => {
    const json = {
      nodes: [node('A'), node('B'), node('C'), node('D')],
      edges: [edge('A', 'C'), edge('A', 'B'), edge('B', 'D'), edge('C', 'D')],
    };
    const first = sort(json);
    expect(sort(json)).toEqual(first);
    expect(first).toEqual(['A', 'C', 'B', 'D']);
  });

  it('does not change the inDegree map from buildGraph', () => {
    const graph = buildGraph({
      nodes: [node('A'), node('B'), node('C')],
      edges: [edge('A', 'B'), edge('B', 'C')],
    });
    const before = new Map(graph.inDegree);

    topologicalSort(graph);

    expect(graph.inDegree).toEqual(before);
  });
});

describe('topologicalSort: cycles', () => {
  it('rejects A -> B -> C -> A and reports the cycle', () => {
    const json = {
      nodes: [node('A'), node('B'), node('C')],
      edges: [edge('A', 'B'), edge('B', 'C'), edge('C', 'A')],
    };
    const err = catchError(json);
    expect(err).toBeInstanceOf(CycleError);
    expect(err.cycle).toEqual(['A', 'B', 'C', 'A']);
    expect(err.stuckNodes).toEqual(['A', 'B', 'C']);
  });

  it('rejects a self-loop A -> A', () => {
    const err = catchError({ nodes: [node('A')], edges: [edge('A', 'A')] });
    expect(err).toBeInstanceOf(CycleError);
    expect(err.cycle).toEqual(['A', 'A']);
  });

  it('a node after the cycle is stuck, but is not part of the cycle', () => {
    const json = {
      nodes: [node('D'), node('A'), node('B'), node('C')],
      edges: [edge('A', 'B'), edge('B', 'C'), edge('C', 'A'), edge('C', 'D')],
    };
    const err = catchError(json);
    expect(err.stuckNodes).toEqual(['D', 'A', 'B', 'C']);
    expect(err.cycle).not.toContain('D');
    expect(err.cycle).toHaveLength(4); 
    expectRealCycle(json, err.cycle);
  });

  it('rejects a graph with a cycle in one part and a valid chain in another', () => {
    const json = {
      nodes: [node('X'), node('Y'), node('A'), node('B')],
      edges: [edge('X', 'Y'), edge('A', 'B'), edge('B', 'A')],
    };
    const err = catchError(json);
    expect(err).toBeInstanceOf(CycleError);
    expect(err.stuckNodes).toEqual(['A', 'B']);
    expectRealCycle(json, err.cycle);
  });

  it('CycleError is also a GraphValidationError, with .name and .errors', () => {
    const err = catchError({
      nodes: [node('A'), node('B'), node('C')],
      edges: [edge('A', 'B'), edge('B', 'C'), edge('C', 'A')],
    });
    expect(err).toBeInstanceOf(GraphValidationError);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('CycleError');
    expect(err.errors).toEqual(['graph: contains a cycle: "A" -> "B" -> "C" -> "A"']);
  });

  it('rejects demo workflow 7 (fixture file)', () => {
    const fixtureUrl = new URL('./fixtures/workflow-7-cycle-rejection.json', import.meta.url);
    const json = JSON.parse(readFileSync(fixtureUrl, 'utf8'));

    const graph = buildGraph(json);
    expect(() => topologicalSort(graph)).toThrow(CycleError);

    const err = catchError(json);
    expect(err.cycle).toEqual(['A', 'B', 'C', 'A']);
  });
});
