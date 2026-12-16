import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { withLayout, COLUMN_WIDTH, ROW_HEIGHT } from '../../client/src/lib/layout.js';
import { toFlow } from '../../client/src/lib/flowGraph.js';

const loadFixture = (file) => JSON.parse(readFileSync(new URL(`../fixtures/${file}`, import.meta.url), 'utf8'));
const node = (id, position) => (position ? { id, position } : { id });
const edge = (source, target) => ({ source, target });
const positionsOf = (nodes) => Object.fromEntries(nodes.map((n) => [n.id, n.position]));
const at = (column, row) => ({ x: column * COLUMN_WIDTH, y: row * ROW_HEIGHT });

describe('withLayout', () => {
  it('a chain gets one node per column', () => {
    const nodes = [node('a'), node('b'), node('c')];
    const laid = withLayout(nodes, [edge('a', 'b'), edge('b', 'c')]);
    expect(positionsOf(laid)).toEqual({ a: at(0, 0), b: at(1, 0), c: at(2, 0) });
  });

  it('a diamond puts both middle nodes in column 1', () => {
    const nodes = [node('a'), node('b'), node('c'), node('d')];
    const edges = [edge('a', 'b'), edge('a', 'c'), edge('b', 'd'), edge('c', 'd')];
    expect(positionsOf(withLayout(nodes, edges))).toEqual({ a: at(0, 0), b: at(1, 0), c: at(1, 1), d: at(2, 0) });
  });

  it('a node goes one column right of its deepest parent', () => {
    const nodes = [node('a'), node('b'), node('c')];
    const edges = [edge('a', 'b'), edge('b', 'c'), edge('a', 'c')];
    expect(positionsOf(withLayout(nodes, edges))).toEqual({ a: at(0, 0), b: at(1, 0), c: at(2, 0) });
  });

  it('fixture 4: weather and isHot in a line, both branches in column 3', () => {
    const { nodes, edges } = toFlow(loadFixture('workflow-4-branching.json'));
    expect(positionsOf(withLayout(nodes, edges))).toEqual({
      start: at(0, 0),
      weather: at(1, 0),
      isHot: at(2, 0),
      alert: at(3, 0),
      normalLog: at(3, 1),
    });
  });

  it('nodes that already have a position keep it; only the others are placed', () => {
    const nodes = [node('a', { x: 7, y: 8 }), node('b'), node('c', { x: -1, y: -2 })];
    const laid = withLayout(nodes, [edge('a', 'b'), edge('b', 'c')]);
    expect(positionsOf(laid)).toEqual({ a: { x: 7, y: 8 }, b: at(1, 0), c: { x: -1, y: -2 } });
    expect(laid[0]).toBe(nodes[0]);
  });

  it('every node positioned: the same array back', () => {
    const nodes = [node('a', { x: 0, y: 0 })];
    expect(withLayout(nodes, [])).toBe(nodes);
  });

  it('does not change its input, and the same input gives the same output', () => {
    const nodes = [node('a'), node('b')];
    const edges = [edge('a', 'b')];
    const before = structuredClone(nodes);
    const first = withLayout(nodes, edges);
    expect(nodes).toEqual(before);
    expect(withLayout(nodes, edges)).toEqual(first);
  });

  it('a cycle does not throw: the nodes in or after the cycle go in one extra column', () => {
    const nodes = [node('s'), node('x'), node('a'), node('b'), node('c'), node('after')];
    const edges = [edge('s', 'x'), edge('x', 'a'), edge('a', 'b'), edge('b', 'c'), edge('c', 'a'), edge('c', 'after')];
    const laid = positionsOf(withLayout(nodes, edges));
    expect(laid.s).toEqual(at(0, 0));
    expect(laid.x).toEqual(at(1, 0));
    for (const id of ['a', 'b', 'c', 'after']) expect(laid[id].x).toBe(2 * COLUMN_WIDTH);
    expect(new Set(['a', 'b', 'c', 'after'].map((id) => laid[id].y)).size).toBe(4);
  });

  it('fixture 7 (only a cycle) does not throw: all three in column 0', () => {
    const { nodes, edges } = toFlow(loadFixture('workflow-7-cycle-rejection.json'));
    const laid = withLayout(nodes, edges);
    expect(laid.map((n) => n.position.x)).toEqual([0, 0, 0]);
  });
});
