import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { runGraph, payloadsOf, runDisplayNodes, SELECTED_RUN_NODE_CLASS } from '../../client/src/lib/runGraph.js';
import { initialRunState, applyEvent } from '../../client/src/lib/runState.js';
import { FLOW_NODE_TYPE, toFlow } from '../../client/src/lib/flowGraph.js';

const fixturesDir = new URL('../fixtures/', import.meta.url);
const fixtureFiles = readdirSync(fixturesDir).filter((file) => file.endsWith('.json'));
const loadFixture = (file) => JSON.parse(readFileSync(new URL(file, fixturesDir), 'utf8'));

function runOf(workflow) {
  return { id: 'r1', snapshot: { nodes: workflow.nodes, edges: workflow.edges }, input: { city: 'Delhi' } };
}

function hasKeyDeep(value, key) {
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((item) => hasKeyDeep(item, key));
  return Object.keys(value).some((name) => name === key || hasKeyDeep(value[name], key));
}

describe('runGraph', () => {
  it.each(fixtureFiles)('%s: every node and edge is drawn, each node with a position', (file) => {
    const workflow = loadFixture(file);
    const { nodes, edges } = runGraph(runOf(workflow));
    expect(nodes.map((node) => node.id)).toEqual(workflow.nodes.map((node) => node.id));
    expect(nodes.every((node) => node.type === FLOW_NODE_TYPE && Number.isFinite(node.position.x) && Number.isFinite(node.position.y))).toBe(true);
    expect(edges).toEqual(toFlow(workflow).edges);
  });

  it('keeps saved positions; a run saved before positions existed gets a layout', () => {
    const workflow = loadFixture('workflow-1-linear-basics.json');
    const placed = { ...workflow, nodes: workflow.nodes.map((node, i) => ({ ...node, position: { x: i * 10, y: 5 } })) };
    expect(runGraph(runOf(placed)).nodes.map((node) => node.position)).toEqual(placed.nodes.map((node) => node.position));
    expect(runGraph(runOf(workflow)).nodes[0].position).toEqual({ x: 0, y: 0 });
  });

  it('never carries a node config: no "config" key, no webhook secret, no headers or addresses', () => {
    const workflow = loadFixture('workflow-6-webhook.json');
    const secret = workflow.nodes.find((node) => node.type === 'webhook').config.secret;
    const withHeaders = {
      ...workflow,
      nodes: [
        ...workflow.nodes,
        { id: 'call', type: 'httpRequest', config: { method: 'GET', url: 'https://example.com', headers: { Authorization: 'Bearer hidden-token' } } },
      ],
    };
    const graph = runGraph(runOf(withHeaders));
    const visible = JSON.stringify({ nodes: graph.nodes, edges: graph.edges, meta: [...graph.meta] });

    expect(hasKeyDeep(graph.nodes, 'config')).toBe(false);
    expect(visible).not.toContain(secret);
    expect(visible).not.toContain('hidden-token');
    expect(visible).not.toContain('ops@example.com');
  });

  it('keeps the node type and description for the cards', () => {
    const workflow = loadFixture('workflow-4-branching.json');
    const weather = runGraph(runOf(workflow)).nodes.find((node) => node.id === 'weather');
    expect(weather.data).toEqual({ nodeType: 'httpRequest', description: workflow.nodes[1].description });
  });

  it('meta has the wait of each Delay node only', () => {
    const { meta } = runGraph(runOf(loadFixture('workflow-1-linear-basics.json')));
    expect([...meta]).toEqual([['wait', { delayMs: 2000 }]]);
    expect([...runGraph(runOf(loadFixture('workflow-4-branching.json'))).meta]).toEqual([]);
  });

  it('a missing snapshot draws nothing', () => {
    expect(runGraph({})).toEqual({ nodes: [], edges: [], meta: new Map() });
  });
});

describe('payloadsOf', () => {
  it('the run input and each node\'s full input and output', () => {
    const response = {
      run: { id: 'r1', input: { city: 'Delhi' } },
      nodeRuns: [
        { nodeId: 'start', input: { city: 'Delhi' }, output: { city: 'Delhi' }, logs: [] },
        { nodeId: 'weather', input: { city: 'Delhi' }, output: null },
        { nodeId: 'alert' },
      ],
    };
    const payloads = payloadsOf(response);
    expect(payloads.input).toEqual({ city: 'Delhi' });
    expect([...payloads.nodes]).toEqual([
      ['start', { input: { city: 'Delhi' }, output: { city: 'Delhi' } }],
      ['weather', { input: { city: 'Delhi' }, output: null }],
      ['alert', { input: null, output: null }],
    ]);
  });

  it('a run with no input gives null', () => {
    expect(payloadsOf({ run: { id: 'r1' }, nodeRuns: [] })).toEqual({ input: null, nodes: new Map() });
  });
});

describe('runDisplayNodes', () => {
  const workflow = loadFixture('workflow-1-linear-basics.json');
  const graph = runGraph(runOf(workflow));
  const measuredNodes = graph.nodes.map((node) => ({ ...node, measured: { width: 150, height: 50 } }));
  const snapshotState = applyEvent(initialRunState(), {
    event: 'snapshot',
    data: {
      run: { id: 'r1', status: 'running', logs: [], logCount: 0 },
      nodes: [
        { nodeId: 'start', type: 'manual', state: 'success', logs: [], logCount: 0 },
        { nodeId: 'wait', type: 'delay', state: 'pending', queuedAt: '2026-12-16T10:00:00.000Z', logs: [], logCount: 0 },
      ],
    },
  });

  it('keeps every base field (position, measured) and adds the run data', () => {
    const display = runDisplayNodes(measuredNodes, snapshotState, graph.meta, null);
    const start = display.find((node) => node.id === 'start');
    expect(start.position).toEqual(measuredNodes[0].position);
    expect(start.measured).toEqual({ width: 150, height: 50 });
    expect(start.data).toEqual({ ...measuredNodes[0].data, run: { stateClass: 'run-node--success', badges: [] } });

    const wait = display.find((node) => node.id === 'wait');
    expect(wait.data.run.badges).toEqual([{ kind: 'waits', until: '2026-12-16T10:00:02.000Z' }]);
    expect(display.find((node) => node.id === 'shape').data.run).toBeNull();
  });

  it('before the snapshot every node has run null', () => {
    const display = runDisplayNodes(measuredNodes, initialRunState(), graph.meta, null);
    expect(display.every((node) => node.data.run === null)).toBe(true);
  });

  it('only the selected node gets the selected class', () => {
    const display = runDisplayNodes(measuredNodes, snapshotState, graph.meta, 'wait');
    expect(display.filter((node) => node.className === SELECTED_RUN_NODE_CLASS).map((node) => node.id)).toEqual(['wait']);
    expect(runDisplayNodes(measuredNodes, snapshotState, graph.meta, null).some((node) => 'className' in node)).toBe(false);
  });

  it('never changes its input and never adds a config', () => {
    const copy = structuredClone(measuredNodes);
    const display = runDisplayNodes(measuredNodes, snapshotState, graph.meta, 'start');
    expect(measuredNodes).toEqual(copy);
    expect(hasKeyDeep(display, 'config')).toBe(false);
  });
});
