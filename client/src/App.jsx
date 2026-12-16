import { useCallback, useEffect, useRef, useState } from 'react';
import { getWorkflow, getWorkflows } from './api.js';
import { Editor } from './Editor.jsx';
import { ErrorBox } from './ErrorBox.jsx';

const DISCARD_QUESTION = 'Discard unsaved changes?';

function WorkflowList({ workflows, selectedId, onSelect }) {
  if (workflows.length === 0) return <p className="muted">No workflows saved yet.</p>;
  return (
    <ul className="workflow-list">
      {workflows.map((workflow) => (
        <li key={workflow.id}>
          <button
            type="button"
            className={workflow.id === selectedId ? 'workflow-item workflow-item--selected' : 'workflow-item'}
            onClick={() => onSelect(workflow.id)}
          >
            <span className="workflow-item__name">{workflow.name}</span>
            <span className="muted">{workflow.nodeCount} nodes</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

export function App() {
  const [workflows, setWorkflows] = useState(null);
  const [listError, setListError] = useState(null);
  const [selectedId, setSelectedId] = useState(null);
  const [opened, setOpened] = useState(null);
  const dirtyRef = useRef(false);
  const openCount = useRef(0);

  const loadList = useCallback(() => {
    let active = true;
    getWorkflows()
      .then((list) => {
        if (!active) return;
        setWorkflows(list);
        setListError(null);
      })
      .catch((err) => active && setListError(err));
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => loadList(), [loadList]);

  useEffect(() => {
    if (opened === null || opened.id === null || opened.workflow !== null || opened.error !== null) return undefined;
    let active = true;
    getWorkflow(opened.id)
      .then((workflow) => active && setOpened((current) => (current.key === opened.key ? { ...current, workflow } : current)))
      .catch((err) => active && setOpened((current) => (current.key === opened.key ? { ...current, error: err } : current)));
    return () => {
      active = false;
    };
  }, [opened]);

  function mayLeave() {
    return !dirtyRef.current || window.confirm(DISCARD_QUESTION);
  }

  function open(id) {
    if (opened !== null && opened.error === null && id !== null && selectedId === id) return;
    if (!mayLeave()) return;
    dirtyRef.current = false;
    openCount.current += 1;
    setSelectedId(id);
    setOpened({ key: openCount.current, id, workflow: id === null ? { nodes: [], edges: [] } : null, error: null });
  }

  const onDirtyChange = useCallback((dirty) => {
    dirtyRef.current = dirty;
  }, []);

  const onSaved = useCallback(
    (id) => {
      setSelectedId(id);
      loadList();
    },
    [loadList],
  );

  return (
    <div className="app">
      <aside className="sidebar">
        <div className="sidebar__header">
          <h1 className="sidebar__title">Workflows</h1>
          <button type="button" className="button" onClick={() => open(null)}>
            New workflow
          </button>
        </div>
        <ErrorBox error={listError} />
        {workflows === null && !listError && <p className="muted">Loading…</p>}
        {workflows !== null && <WorkflowList workflows={workflows} selectedId={selectedId} onSelect={open} />}
      </aside>
      <main className="main">
        {opened === null && <p className="muted center">Pick a workflow on the left, or start a new one.</p>}
        {opened !== null && <ErrorBox error={opened.error} />}
        {opened !== null && opened.workflow === null && !opened.error && <p className="muted center">Loading…</p>}
        {opened !== null && opened.workflow !== null && (
          <Editor key={opened.key} workflow={opened.workflow} onSaved={onSaved} onDirtyChange={onDirtyChange} />
        )}
      </main>
    </div>
  );
}
