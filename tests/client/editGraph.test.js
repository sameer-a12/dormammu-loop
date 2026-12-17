import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import {
  canConnect,
  connectionToEdge,
  newNodeId,
  newNode,
  findCycle,
  workflowBody,
  isDirty,
  openWorkflow,
  NEW_WORKFLOW_NAME,
  renameNode,
  parseConfigText,
  configText,
  setNodeConfig,
  setNodeDescription,
  setDraft,
  renameDraft,
  withoutDrafts,
  removedNodeIds,
  draftProblems,
  editorStatus,
} from '../../client/src/lib/editGraph.js';
import { toWorkflow } from '../../client/src/lib/flowGraph.js';
import { FLOW_NODE_TYPE, toFlow } from '../../client/src/lib/flowGraph.js';
import { checkNodeId } from '../../shared/jsonData.js';
import { validateWorkflow } from '../../shared/engine.js';

const fixturesDir = new URL('../fixtures/', import.meta.url);
const fixtureFiles = readdirSync(fixturesDir).filter((file) => file.endsWith('.json'));
const loadFixture = (file) => JSON.parse(readFileSync(new URL(file, fixturesDir), 'utf8'));

const flowNode = (id, nodeType, position = { x: 0, y: 0 }) => ({
  id,
  type: FLOW_NODE_TYPE,
  position,
  data: { nodeType, config: {} },
});

const NODES = [
  flowNode('start', 'manual'),
  flowNode('check', 'conditional'),
  flowNode('shape', 'transform'),
  flowNode('other', 'transform'),
  flowNode('hook', 'webhook'),
];

describe('canConnect', () => {
  it('accepts a normal edge and a Conditional edge from a branch handle', () => {
    expect(canConnect({ source: 'start', target: 'check', sourceHandle: null }, NODES, [])).toEqual({ ok: true, reason: null });
    expect(canConnect({ source: 'check', target: 'shape', sourceHandle: 'true' }, NODES, []).ok).toBe(true);
  });

  it('rejects a self-loop', () => {
    expect(canConnect({ source: 'shape', target: 'shape', sourceHandle: null }, NODES, [])).toEqual({
      ok: false,
      reason: 'a node cannot connect to itself',
    });
  });

  it('rejects an edge into a trigger', () => {
    expect(canConnect({ source: 'shape', target: 'hook', sourceHandle: null }, NODES, [])).toEqual({
      ok: false,
      reason: '"hook" is a trigger and cannot have parents',
    });
  });

  it('rejects a duplicate with the same source and target, whatever the branch', () => {
    const edges = [{ id: 'check->shape', source: 'check', target: 'shape', sourceHandle: 'true' }];
    expect(canConnect({ source: 'check', target: 'shape', sourceHandle: 'false' }, NODES, edges)).toEqual({
      ok: false,
      reason: '"check" is already connected to "shape"',
    });
    const plain = [{ id: 'start->shape', source: 'start', target: 'shape' }];
    expect(canConnect({ source: 'start', target: 'shape', sourceHandle: null }, NODES, plain).ok).toBe(false);
  });

  it('rejects a Conditional edge without a branch handle, and unknown nodes', () => {
    expect(canConnect({ source: 'check', target: 'shape', sourceHandle: null }, NODES, [])).toEqual({
      ok: false,
      reason: 'connect from the "true" or "false" handle of "check"',
    });
    expect(canConnect({ source: 'ghost', target: 'shape', sourceHandle: null }, NODES, []).ok).toBe(false);
  });

  it('does not reject a cycle (the server is the judge)', () => {
    const edges = [
      { id: 'shape->other', source: 'shape', target: 'other' },
    ];
    expect(canConnect({ source: 'other', target: 'shape', sourceHandle: null }, NODES, edges).ok).toBe(true);
  });
});

describe('connectionToEdge', () => {
  it('a Conditional edge keeps its branch from the handle; others get none', () => {
    expect(connectionToEdge({ source: 'check', target: 'shape', sourceHandle: 'false' }, NODES)).toEqual({
      id: 'check->shape',
      source: 'check',
      target: 'shape',
      sourceHandle: 'false',
      label: 'false',
    });
    expect(connectionToEdge({ source: 'start', target: 'check', sourceHandle: null }, NODES)).toEqual({
      id: 'start->check',
      source: 'start',
      target: 'check',
    });
  });
});

describe('newNodeId and newNode', () => {
  it('picks the first free number, filling gaps', () => {
    expect(newNodeId('transform', [])).toBe('transform_1');
    const nodes = [flowNode('transform_1', 'transform'), flowNode('transform_3', 'transform')];
    expect(newNodeId('transform', nodes)).toBe('transform_2');
    expect(newNodeId('delay', nodes)).toBe('delay_1');
  });

  it('every generated id passes the server id rule', () => {
    for (const type of ['manual', 'webhook', 'cron', 'httpRequest', 'sendEmail', 'databaseWrite', 'conditional']) {
      expect(checkNodeId(newNodeId(type, []))).toBeNull();
    }
  });

  it('newNode builds a flow node with the default config at the drop position', () => {
    expect(newNode('delay', { x: 12.5, y: -3 }, [])).toEqual({
      id: 'delay_1',
      type: FLOW_NODE_TYPE,
      position: { x: 12.5, y: -3 },
      data: { nodeType: 'delay', config: { ms: 1000 } },
    });
  });
});

describe('findCycle', () => {
  const idsOf = (workflow) => workflow.nodes.map((node) => node.id);

  it('fixture 7: the loop, matching the server message', () => {
    const workflow = loadFixture('workflow-7-cycle-rejection.json');
    const cycle = findCycle(idsOf(workflow), workflow.edges);
    expect([...cycle].sort()).toEqual(['A', 'B', 'C']);
    const path = [...cycle, cycle[0]].map((id) => `"${id}"`).join(' -> ');
    expect(validateWorkflow(workflow)).toContain(`graph: contains a cycle: ${path}`);
  });

  it('no cycle: an empty list, for every other fixture', () => {
    for (const file of fixtureFiles.filter((name) => !name.includes('cycle'))) {
      const workflow = loadFixture(file);
      expect(findCycle(idsOf(workflow), workflow.edges)).toEqual([]);
    }
  });

  it('nodes before and after the loop are not marked', () => {
    const ids = ['s', 'x', 'a', 'b', 'c', 'after'];
    const edges = [
      { source: 's', target: 'x' },
      { source: 'x', target: 'a' },
      { source: 'a', target: 'b' },
      { source: 'b', target: 'c' },
      { source: 'c', target: 'a' },
      { source: 'c', target: 'after' },
    ];
    expect([...findCycle(ids, edges)].sort()).toEqual(['a', 'b', 'c']);
  });

  it('an empty graph has no cycle', () => {
    expect(findCycle([], [])).toEqual([]);
  });
});

describe('workflowBody', () => {
  it('has exactly name, description, nodes and edges', () => {
    const body = workflowBody({ name: 'x', description: 'd', nodes: [flowNode('start', 'manual')], edges: [] });
    expect(Object.keys(body)).toEqual(['name', 'description', 'nodes', 'edges']);
    expect(body.nodes).toEqual([{ id: 'start', type: 'manual', config: {}, position: { x: 0, y: 0 } }]);
  });

  it('no description key when there is none', () => {
    const body = workflowBody({ name: 'x', description: undefined, nodes: [], edges: [] });
    expect(Object.keys(body)).toEqual(['name', 'nodes', 'edges']);
  });

  it('keeps every field the server stores from a client, as loaded', () => {
    const fixture = loadFixture('workflow-4-branching.json');
    const opened = openWorkflow({ ...fixture, id: 'abc', createdAt: 'x', updatedAt: 'y' });
    const body = workflowBody({ ...opened });
    expect(body.name).toBe(fixture.name);
    expect(body.description).toBe(fixture.description);
    expect(body.edges).toEqual(fixture.edges);
    expect(body.nodes.map(({ position, ...node }) => node)).toEqual(
      fixture.nodes.map((node) => ({ ...node, config: node.config ?? {} })),
    );
  });
});

describe('isDirty', () => {
  it.each(fixtureFiles)('opening %s (with layout) is not dirty', (file) => {
    const opened = openWorkflow({ ...loadFixture(file), id: 'abc' });
    const current = workflowBody({ ...opened });
    expect(isDirty(opened.baseline, current)).toBe(false);
  });

  it('a new workflow is not dirty until something changes', () => {
    const opened = openWorkflow(null);
    expect(opened).toMatchObject({ id: null, name: NEW_WORKFLOW_NAME, nodes: [], edges: [] });
    expect(isDirty(opened.baseline, workflowBody({ ...opened }))).toBe(false);
    const withNode = workflowBody({ ...opened, nodes: [newNode('manual', { x: 0, y: 0 }, [])] });
    expect(isDirty(opened.baseline, withNode)).toBe(true);
  });

  it('a name change is dirty', () => {
    const opened = openWorkflow(loadFixture('workflow-1-linear-basics.json'));
    expect(isDirty(opened.baseline, workflowBody({ ...opened, name: 'Renamed' }))).toBe(true);
  });

  it('a moved node is dirty; selected, dragging and measured are not', () => {
    const opened = openWorkflow(loadFixture('workflow-1-linear-basics.json'));
    const moved = opened.nodes.map((node, i) => (i === 1 ? { ...node, position: { x: node.position.x + 1, y: node.position.y } } : node));
    expect(isDirty(opened.baseline, workflowBody({ ...opened, nodes: moved }))).toBe(true);

    const touched = opened.nodes.map((node) => ({ ...node, selected: true, dragging: false, measured: { width: 150, height: 50 } }));
    expect(isDirty(opened.baseline, workflowBody({ ...opened, nodes: touched }))).toBe(false);
  });

  it('a red cycle className on a displayed node is not dirty and never reaches the body', () => {
    const opened = openWorkflow(loadFixture('workflow-7-cycle-rejection.json'));
    const displayed = opened.nodes.map((node) => ({ ...node, className: 'node--cycle' }));
    const body = workflowBody({ ...opened, nodes: displayed });
    expect(isDirty(opened.baseline, body)).toBe(false);
    expect(JSON.stringify(body)).not.toContain('node--cycle');
  });

  it('a new edge is dirty', () => {
    const opened = openWorkflow(loadFixture('workflow-1-linear-basics.json'));
    const edges = [...opened.edges, connectionToEdge({ source: 'start', target: 'notify', sourceHandle: null }, opened.nodes)];
    expect(isDirty(opened.baseline, workflowBody({ ...opened, edges }))).toBe(true);
  });

  it('after a save the sent body is the baseline: not dirty; reopening the saved workflow is not dirty either', () => {
    const opened = openWorkflow(null);
    const nodes = [newNode('manual', { x: 0, y: 0 }, []), newNode('delay', { x: 260.5, y: 10 }, [flowNode('manual_1', 'manual')])];
    const edges = [connectionToEdge({ source: 'manual_1', target: 'delay_1', sourceHandle: null }, nodes)];
    const sent = workflowBody({ ...opened, name: 'Saved one', nodes, edges });
    expect(isDirty(sent, workflowBody({ ...opened, name: 'Saved one', nodes, edges }))).toBe(false);

    const reopened = openWorkflow({ ...sent, id: 'abc', createdAt: 'x', updatedAt: 'y' });
    expect(isDirty(reopened.baseline, workflowBody({ ...reopened }))).toBe(false);
    expect(reopened.baseline).toEqual(sent);
  });

  it('a null baseline (saved, but the schedule sync failed) is always dirty', () => {
    const opened = openWorkflow(loadFixture('workflow-1-linear-basics.json'));
    expect(isDirty(null, workflowBody({ ...opened }))).toBe(true);
  });

  it('toFlow edges and connectionToEdge edges have the same shape', () => {
    const fixture = loadFixture('workflow-4-branching.json');
    const { nodes, edges } = toFlow(fixture);
    const rebuilt = edges.map((edge) => connectionToEdge({ source: edge.source, target: edge.target, sourceHandle: edge.sourceHandle ?? null }, nodes));
    expect(rebuilt).toEqual(edges);
  });
});

describe('renameNode', () => {
  const opened = () => openWorkflow({ ...loadFixture('workflow-4-branching.json'), id: 'abc' });

  it('renames the node and every edge touching it, with new edge ids, keeping the branch', () => {
    const { nodes, edges } = opened();
    const result = renameNode(nodes, edges, 'isHot', 'checkHeat');
    expect(result.ok).toBe(true);
    expect(result.reason).toBeNull();
    expect(result.nodes.map((node) => node.id)).toEqual(['start', 'weather', 'checkHeat', 'alert', 'normalLog']);
    expect(result.edges.map(({ id, source, target, sourceHandle }) => ({ id, source, target, sourceHandle }))).toEqual([
      { id: 'start->weather', source: 'start', target: 'weather', sourceHandle: undefined },
      { id: 'weather->checkHeat', source: 'weather', target: 'checkHeat', sourceHandle: undefined },
      { id: 'checkHeat->alert', source: 'checkHeat', target: 'alert', sourceHandle: 'true' },
      { id: 'checkHeat->normalLog', source: 'checkHeat', target: 'normalLog', sourceHandle: 'false' },
    ]);
    expect(result.edges[0]).toBe(edges[0]);
  });

  it('keeps the rest of the node (type, config, position, selected)', () => {
    const { nodes, edges } = opened();
    const selected = nodes.map((node) => (node.id === 'weather' ? { ...node, selected: true } : node));
    const renamed = renameNode(selected, edges, 'weather', 'fetchWeather').nodes[1];
    const { id, ...rest } = renamed;
    const { id: oldId, ...oldRest } = selected[1];
    expect(id).toBe('fetchWeather');
    expect(oldId).toBe('weather');
    expect(rest).toEqual(oldRest);
    expect(rest.selected).toBe(true);
  });

  it('a renamed workflow still passes validateWorkflow and is dirty; renaming back is not dirty', () => {
    const state = opened();
    const first = renameNode(state.nodes, state.edges, 'weather', 'fetchWeather');
    const body = workflowBody({ ...state, nodes: first.nodes, edges: first.edges });
    expect(validateWorkflow(body)).toEqual([]);
    expect(isDirty(state.baseline, body)).toBe(true);

    const back = renameNode(first.nodes, first.edges, 'fetchWeather', 'weather');
    expect(isDirty(state.baseline, workflowBody({ ...state, nodes: back.nodes, edges: back.edges }))).toBe(false);
  });

  it.each([
    ['', 'id must be 1-64 characters, using only letters, digits, "_" and "-"'],
    ['x'.repeat(65), 'id must be 1-64 characters, using only letters, digits, "_" and "-"'],
    ['a.b', 'id must be 1-64 characters, using only letters, digits, "_" and "-"'],
    ['has space', 'id must be 1-64 characters, using only letters, digits, "_" and "-"'],
    ['a->b', 'id must be 1-64 characters, using only letters, digits, "_" and "-"'],
    ['__proto__', 'id is a reserved word'],
    ['constructor', 'id is a reserved word'],
    ['alert', '"alert" is already used by another node'],
  ])('rejects %j and changes nothing', (newId, reason) => {
    const { nodes, edges } = opened();
    const result = renameNode(nodes, edges, 'weather', newId);
    expect(result).toEqual({ ok: false, reason, nodes, edges });
    expect(result.nodes).toBe(nodes);
    expect(result.edges).toBe(edges);
  });

  it('the same id is a no-op; an unknown node is rejected', () => {
    const { nodes, edges } = opened();
    const same = renameNode(nodes, edges, 'weather', 'weather');
    expect(same.ok).toBe(true);
    expect(same.nodes).toBe(nodes);
    expect(same.edges).toBe(edges);
    expect(renameNode(nodes, edges, 'nope', 'other')).toMatchObject({ ok: false, reason: 'unknown node "nope"' });
  });

  it('every id the server accepts is accepted, and every id it rejects is rejected', () => {
    const { nodes, edges } = opened();
    for (const candidate of ['a', 'A_b-9', 'x'.repeat(64), '', 'a b', 'é', 'prototype']) {
      expect(renameNode(nodes, edges, 'weather', candidate).ok).toBe(checkNodeId(candidate) === null);
    }
  });
});

describe('parseConfigText', () => {
  it('a JSON object is accepted', () => {
    expect(parseConfigText('{ "ms": 5 }')).toEqual({ ok: true, value: { ms: 5 } });
    expect(parseConfigText('{}')).toEqual({ ok: true, value: {} });
  });

  it('invalid JSON gives an error', () => {
    const result = parseConfigText('{ "ms": ');
    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(/^invalid JSON: /);
  });

  it.each(['null', '[]', '[1]', '5', '"text"', 'true'])('%s is not an object', (text) => {
    expect(parseConfigText(text)).toEqual({ ok: false, errors: ['config must be a JSON object'] });
  });

  it('1e400 (Infinity) is caught with the server\'s own check', () => {
    expect(parseConfigText('{ "ms": 1e400 }')).toEqual({ ok: false, errors: ['config.ms: Infinity is not allowed'] });
    expect(parseConfigText('{ "a": { "b": -1e400 } }')).toEqual({ ok: false, errors: ['config.a.b: -Infinity is not allowed'] });
  });

  it('keys MongoDB cannot store are caught too', () => {
    expect(parseConfigText('{ "$where": 1, "a.b": 2 }')).toEqual({
      ok: false,
      errors: ['config: key "$where" must not start with "$"', 'config: key "a.b" must not contain "."'],
    });
  });

  it('configText round-trips through parseConfigText', () => {
    const config = { method: 'GET', url: 'http://127.0.0.1:4001/weather', query: { city: 'city' } };
    expect(configText(config)).toBe(JSON.stringify(config, null, 2));
    expect(parseConfigText(configText(config))).toEqual({ ok: true, value: config });
    expect(configText(undefined)).toBe('{}');
  });
});

describe('setNodeConfig and setNodeDescription', () => {
  it('a config change reaches the body and is dirty', () => {
    const state = openWorkflow(loadFixture('workflow-1-linear-basics.json'));
    const nodes = setNodeConfig(state.nodes, 'wait', { ms: 5 });
    expect(nodes.find((node) => node.id === 'wait').data.config).toEqual({ ms: 5 });
    expect(nodes.filter((node) => node.id !== 'wait')).toEqual(state.nodes.filter((node) => node.id !== 'wait'));
    expect(isDirty(state.baseline, workflowBody({ ...state, nodes }))).toBe(true);
  });

  it('a description is set; an empty one removes the key', () => {
    const state = openWorkflow({ name: 'x', nodes: [{ id: 'start', type: 'manual' }], edges: [] });
    const withText = setNodeDescription(state.nodes, 'start', 'Starts it');
    expect(toWorkflow(withText, []).nodes[0].description).toBe('Starts it');
    expect(isDirty(state.baseline, workflowBody({ ...state, nodes: withText }))).toBe(true);

    const cleared = setNodeDescription(withText, 'start', '');
    expect('description' in cleared[0].data).toBe(false);
    expect(isDirty(state.baseline, workflowBody({ ...state, nodes: cleared }))).toBe(false);
  });
});

describe('config drafts', () => {
  const bad = (text) => ({ text, errors: parseConfigText(text).errors });
  const nodes = [flowNode('a', 'manual'), flowNode('b', 'delay'), flowNode('c', 'transform')];

  it('setDraft adds and removes without changing the old map', () => {
    const empty = new Map();
    const one = setDraft(empty, 'b', bad('{'));
    expect(empty.size).toBe(0);
    expect(one.get('b').text).toBe('{');
    expect(setDraft(one, 'b', null).has('b')).toBe(false);
  });

  it('draftProblems lists bad drafts of existing nodes in node order', () => {
    const drafts = setDraft(setDraft(new Map(), 'c', bad('[]')), 'b', bad('{'));
    expect(draftProblems(drafts, nodes).map((problem) => problem.nodeId)).toEqual(['b', 'c']);
    expect(draftProblems(drafts, nodes)[1].errors).toEqual(['config must be a JSON object']);
    expect(draftProblems(drafts, nodes.filter((node) => node.id !== 'b')).map((problem) => problem.nodeId)).toEqual(['c']);
  });

  it('a renamed node keeps its draft', () => {
    const drafts = renameDraft(setDraft(new Map(), 'b', bad('{')), 'b', 'wait');
    expect(drafts.has('b')).toBe(false);
    expect(drafts.get('wait').text).toBe('{');
    const unchanged = setDraft(new Map(), 'a', bad('{'));
    expect(renameDraft(unchanged, 'b', 'x')).toBe(unchanged);
  });

  it('deleting a node drops its draft, so a new node with the same id starts clean', () => {
    const drafts = setDraft(new Map(), 'transform_1', bad('{'));
    const changes = [{ type: 'remove', id: 'transform_1' }, { type: 'select', id: 'a', selected: false }];
    expect(removedNodeIds(changes)).toEqual(['transform_1']);
    const after = withoutDrafts(drafts, removedNodeIds(changes));
    expect(after.has('transform_1')).toBe(false);
    const reused = [newNode('transform', { x: 0, y: 0 }, [])];
    expect(reused[0].id).toBe('transform_1');
    expect(draftProblems(after, reused)).toEqual([]);
    expect(withoutDrafts(drafts, ['other'])).toBe(drafts);
  });
});

describe('editorStatus', () => {
  it('a bad draft is unsaved and blocks Save, even though the stored config did not change', () => {
    const state = openWorkflow({ ...loadFixture('workflow-1-linear-basics.json'), id: 'abc' });
    const current = workflowBody({ ...state });
    expect(editorStatus({ baseline: state.baseline, current, drafts: new Map(), nodes: state.nodes })).toEqual({
      dirty: false,
      blockedReason: null,
    });

    const drafts = setDraft(setDraft(new Map(), 'wait', { text: '{', errors: ['invalid JSON: x'] }), 'start', { text: '5', errors: ['x'] });
    expect(editorStatus({ baseline: state.baseline, current, drafts, nodes: state.nodes })).toEqual({
      dirty: true,
      blockedReason: 'fix the config JSON of "start", "wait" before saving',
    });
  });

  it('a draft of a node that no longer exists blocks nothing', () => {
    const state = openWorkflow({ ...loadFixture('workflow-1-linear-basics.json'), id: 'abc' });
    const drafts = setDraft(new Map(), 'gone', { text: '{', errors: ['x'] });
    expect(editorStatus({ baseline: state.baseline, current: workflowBody({ ...state }), drafts, nodes: state.nodes })).toEqual({
      dirty: false,
      blockedReason: null,
    });
  });
});
