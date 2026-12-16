import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { FLOW_NODE_TYPE, toFlow, toWorkflow, edgeId, toFlowEdge } from '../../client/src/lib/flowGraph.js';

const fixturesDir = new URL('../fixtures/', import.meta.url);
const fixtureFiles = readdirSync(fixturesDir).filter((file) => file.endsWith('.json'));
const loadFixture = (file) => JSON.parse(readFileSync(new URL(file, fixturesDir), 'utf8'));

const asSaved = (workflow) => ({
  nodes: workflow.nodes.map((node) => ({ ...node, config: node.config ?? {} })),
  edges: workflow.edges,
});

describe('flowGraph: toFlow', () => {
  it('turns nodes and edges into React Flow nodes and edges, with no layout', () => {
    const flow = toFlow({
      nodes: [
        { id: 'start', type: 'manual', config: {} },
        { id: 'check', type: 'conditional', config: { path: 'a', operator: 'eq', value: 1 }, description: 'is a 1?' },
        { id: 'yes', type: 'transform', config: { set: { ok: true } }, position: { x: 10, y: 20 } },
      ],
      edges: [
        { source: 'start', target: 'check' },
        { source: 'check', target: 'yes', branch: 'true' },
      ],
    });

    expect(flow.nodes).toEqual([
      { id: 'start', type: FLOW_NODE_TYPE, data: { nodeType: 'manual', config: {} } },
      {
        id: 'check',
        type: FLOW_NODE_TYPE,
        data: { nodeType: 'conditional', config: { path: 'a', operator: 'eq', value: 1 }, description: 'is a 1?' },
      },
      { id: 'yes', type: FLOW_NODE_TYPE, data: { nodeType: 'transform', config: { set: { ok: true } } }, position: { x: 10, y: 20 } },
    ]);
    expect(flow.edges).toEqual([
      { id: 'start->check', source: 'start', target: 'check' },
      { id: 'check->yes', source: 'check', target: 'yes', sourceHandle: 'true', label: 'true' },
    ]);
  });

  it('a missing config becomes {}, as the server stores it', () => {
    expect(toFlow({ nodes: [{ id: 'a', type: 'manual' }], edges: [] }).nodes[0].data.config).toEqual({});
  });

  it('edge ids are unique in every fixture', () => {
    for (const file of fixtureFiles) {
      const ids = toFlow(loadFixture(file)).edges.map((edge) => edge.id);
      expect(new Set(ids).size).toBe(ids.length);
    }
    expect(edgeId('a', 'b')).toBe('a->b');
  });

  it('toFlowEdge: a branch becomes sourceHandle and label; no branch, no handle', () => {
    expect(toFlowEdge({ source: 'c', target: 'x', branch: 'false' })).toEqual({
      id: 'c->x',
      source: 'c',
      target: 'x',
      sourceHandle: 'false',
      label: 'false',
    });
    expect(toFlowEdge({ source: 'a', target: 'b' })).toEqual({ id: 'a->b', source: 'a', target: 'b' });
    expect(toFlowEdge({ source: 'a', target: 'b', branch: null })).toEqual({ id: 'a->b', source: 'a', target: 'b' });
  });
});

describe('flowGraph: toWorkflow', () => {
  it.each(fixtureFiles)('round trip of %s gives the workflow back', (file) => {
    const workflow = loadFixture(file);
    const flow = toFlow(workflow);
    expect(toWorkflow(flow.nodes, flow.edges)).toEqual(asSaved(workflow));
  });

  it('round trip keeps positions and branches', () => {
    const workflow = {
      nodes: [
        { id: 'start', type: 'manual', config: {}, position: { x: 0, y: 0 } },
        { id: 'check', type: 'conditional', config: { path: 'a', operator: 'eq', value: 1 }, position: { x: 260, y: -40.5 } },
        { id: 'no', type: 'transform', config: { set: { ok: false } }, description: 'the false side', position: { x: 520, y: 0 } },
      ],
      edges: [
        { source: 'start', target: 'check' },
        { source: 'check', target: 'no', branch: 'false' },
      ],
    };
    const flow = toFlow(workflow);
    expect(toWorkflow(flow.nodes, flow.edges)).toEqual(workflow);
  });

  it('copies only id, type, config, description and position {x, y}, never React Flow fields', () => {
    const flowNode = {
      id: 'shape',
      type: FLOW_NODE_TYPE,
      position: { x: 1, y: 2, z: 3 },
      data: { nodeType: 'transform', config: { set: {} }, description: 'd', status: 'running' },
      measured: { width: 150, height: 50 },
      selected: true,
      dragging: false,
      width: 150,
      height: 50,
      internals: { z: 0 },
    };
    const flowEdge = {
      id: 'start->shape',
      source: 'start',
      target: 'shape',
      sourceHandle: null,
      targetHandle: null,
      selected: true,
      animated: true,
      label: 'x',
    };

    const { nodes, edges } = toWorkflow([flowNode], [flowEdge]);
    expect(nodes).toEqual([
      { id: 'shape', type: 'transform', config: { set: {} }, description: 'd', position: { x: 1, y: 2 } },
    ]);
    expect(edges).toEqual([{ source: 'start', target: 'shape' }]);
  });

  it('a node with no position has no position key', () => {
    const { nodes } = toWorkflow([{ id: 'a', type: FLOW_NODE_TYPE, data: { nodeType: 'manual', config: {} } }], []);
    expect(nodes[0]).not.toHaveProperty('position');
  });
});
