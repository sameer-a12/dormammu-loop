import { useEffect, useMemo, useRef, useState } from 'react';
import { ReactFlowProvider, useEdgesState, useNodesState } from '@xyflow/react';
import { createWorkflow, savedWorkflowIdFrom, updateWorkflow } from './api.js';
import {
  editorStatus,
  findCycle,
  openWorkflow,
  parseConfigText,
  removedNodeIds,
  renameDraft,
  renameNode,
  setDraft,
  setNodeConfig,
  setNodeDescription,
  withoutDrafts,
  workflowBody,
} from './lib/editGraph.js';
import { NodePanel } from './NodePanel.jsx';
import { Palette } from './Palette.jsx';
import { RunPanel } from './RunPanel.jsx';
import { RunView } from './RunView.jsx';
import { Toolbar } from './Toolbar.jsx';
import { WorkflowCanvas } from './WorkflowCanvas.jsx';

function EditorInner({ workflow, onSaved, onDirtyChange }) {
  const initial = useMemo(() => openWorkflow(workflow), [workflow]);
  const [id, setId] = useState(initial.id);
  const [name, setName] = useState(initial.name);
  const [nodes, setNodes, onNodesChange] = useNodesState(initial.nodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState(initial.edges);
  const [baseline, setBaseline] = useState(initial.baseline);
  const [drafts, setDrafts] = useState(() => new Map());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [tab, setTab] = useState('node');
  const [viewRunId, setViewRunId] = useState(null);
  const [runInputText, setRunInputText] = useState('{}');
  const savingRef = useRef(false);

  const current = useMemo(
    () => workflowBody({ name, description: initial.description, nodes, edges }),
    [name, initial.description, nodes, edges],
  );
  const { dirty, blockedReason } = editorStatus({ baseline, current, drafts, nodes });

  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);

  const topologyKey = JSON.stringify([
    nodes.map((node) => node.id),
    edges.map((edge) => [edge.source, edge.target]),
  ]);
  const cycle = useMemo(() => {
    const [ids, pairs] = JSON.parse(topologyKey);
    return findCycle(
      ids,
      pairs.map(([source, target]) => ({ source, target })),
    );
  }, [topologyKey]);
  const cycleIds = useMemo(() => new Set(cycle), [cycle]);

  const selectedNodes = nodes.filter((node) => node.selected);
  const selected = selectedNodes.length === 1 ? selectedNodes[0] : null;

  function handleNodesChange(changes) {
    onNodesChange(changes);
    const removed = removedNodeIds(changes);
    if (removed.length > 0) setDrafts((currentDrafts) => withoutDrafts(currentDrafts, removed));
  }

  function rename(oldId, newId) {
    const result = renameNode(nodes, edges, oldId, newId);
    if (result.ok && result.nodes !== nodes) {
      setNodes(result.nodes);
      setEdges(result.edges);
      setDrafts((currentDrafts) => renameDraft(currentDrafts, oldId, newId));
    }
    return result;
  }

  function changeDescription(nodeId, text) {
    setNodes((currentNodes) => setNodeDescription(currentNodes, nodeId, text));
  }

  function changeConfigText(nodeId, text) {
    const result = parseConfigText(text);
    if (result.ok) {
      setNodes((currentNodes) => setNodeConfig(currentNodes, nodeId, result.value));
      setDrafts((currentDrafts) => setDraft(currentDrafts, nodeId, null));
    } else {
      setDrafts((currentDrafts) => setDraft(currentDrafts, nodeId, { text, errors: result.errors }));
    }
  }

  async function save() {
    if (savingRef.current || blockedReason !== null) return;
    savingRef.current = true;
    setSaving(true);
    const body = current;
    try {
      const saved = id === null ? await createWorkflow(body) : await updateWorkflow(id, body);
      setId(saved.id);
      setBaseline(body);
      setError(null);
      onSaved(saved.id);
    } catch (err) {
      const savedId = savedWorkflowIdFrom(err);
      if (savedId !== null) {
        setId(savedId);
        setBaseline(null);
        onSaved(savedId);
      }
      setError(err);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  return (
    <div className="editor">
      <Toolbar
        name={name}
        onNameChange={setName}
        onSave={save}
        saving={saving}
        dirty={dirty}
        savedOnce={id !== null}
        error={error}
        cycle={cycle}
        blockedReason={blockedReason}
      />
      {viewRunId !== null ? (
        <RunView key={viewRunId} runId={viewRunId} onBack={() => setViewRunId(null)} />
      ) : (
        <div className="editor__body">
          <Palette />
          <WorkflowCanvas
            nodes={nodes}
            edges={edges}
            onNodesChange={handleNodesChange}
            onEdgesChange={onEdgesChange}
            setNodes={setNodes}
            setEdges={setEdges}
            cycleIds={cycleIds}
          />
          <aside className="panel">
            <div className="tabs">
              <button type="button" className={tab === 'node' ? 'tab tab--active' : 'tab'} onClick={() => setTab('node')}>
                Node
              </button>
              <button type="button" className={tab === 'runs' ? 'tab tab--active' : 'tab'} onClick={() => setTab('runs')}>
                Runs
              </button>
            </div>
            {tab === 'runs' ? (
              <RunPanel
                workflowId={id}
                dirty={dirty}
                inputText={runInputText}
                onInputTextChange={setRunInputText}
                onOpenRun={setViewRunId}
              />
            ) : selected === null ? (
              <p className="muted">Select one node to edit its id, description and config.</p>
            ) : (
              <NodePanel
                key={selected.id}
                node={selected}
                workflowId={id}
                dirty={dirty}
                draft={drafts.get(selected.id) ?? null}
                onRename={rename}
                onDescriptionChange={changeDescription}
                onConfigTextChange={changeConfigText}
              />
            )}
          </aside>
        </div>
      )}
    </div>
  );
}

export function Editor(props) {
  return (
    <ReactFlowProvider>
      <EditorInner {...props} />
    </ReactFlowProvider>
  );
}
