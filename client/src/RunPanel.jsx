import { useEffect, useRef, useState } from 'react';
import { getRuns, startRun } from './api.js';
import { ErrorBox } from './ErrorBox.jsx';
import { parseJsonObject } from './lib/jsonText.js';
import { durationText } from './lib/runState.js';

function disabledNote({ workflowId, dirty, starting }) {
  if (workflowId === null) return 'Save the workflow first.';
  if (dirty) return 'Save your changes first: a run uses the saved workflow.';
  if (starting) return 'Starting…';
  return null;
}

function RunHistory({ workflowId, onOpenRun }) {
  const [runs, setRuns] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    let active = true;
    getRuns(workflowId)
      .then((list) => active && setRuns(list))
      .catch((err) => active && setError(err));
    return () => {
      active = false;
    };
  }, [workflowId]);

  if (error) return <ErrorBox error={error} />;
  if (runs === null) return <p className="muted">Loading runs…</p>;
  if (runs.length === 0) return <p className="muted">No runs yet.</p>;

  return (
    <>
      <ul className="run-list">
        {runs.map((run) => {
          const duration = durationText(run.startedAt, run.finishedAt);
          return (
            <li key={run.id}>
              <button type="button" className="run-item" onClick={() => onOpenRun(run.id)}>
                <span className={`status-dot status-dot--${run.status}`} />
                <span className="run-item__main">
                  <span>{run.startedAt ? new Date(run.startedAt).toLocaleString() : '—'}</span>
                  <span className="muted">
                    {run.status} · {run.trigger ?? 'manual'}
                    {duration !== null && ` · ${duration}`}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      <p className="muted">Only the newest 50 runs are shown.</p>
    </>
  );
}

export function RunPanel({ workflowId, dirty, inputText, onInputTextChange, onOpenRun }) {
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState(null);
  const startingRef = useRef(false);

  const parsed = parseJsonObject(inputText, 'input');
  const note = disabledNote({ workflowId, dirty, starting });
  const disabled = note !== null || !parsed.ok;

  async function runNow() {
    if (startingRef.current || disabled) return;
    startingRef.current = true;
    setStarting(true);
    try {
      const started = await startRun(workflowId, parsed.value);
      setError(null);
      onOpenRun(started.runId);
    } catch (err) {
      setError(err);
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  }

  return (
    <div className="panel__body">
      <label className="panel__field">
        <span className="panel__label">Run input (JSON object)</span>
        <textarea
          className={parsed.ok ? 'panel__input panel__config' : 'panel__input panel__config panel__input--bad'}
          rows={6}
          value={inputText}
          onChange={(event) => onInputTextChange(event.target.value)}
          spellCheck={false}
        />
        {!parsed.ok && (
          <ul className="panel__errors">
            {parsed.errors.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        )}
      </label>
      <div>
        <button type="button" className="button button--primary" onClick={runNow} disabled={disabled}>
          Run now
        </button>
        {note && <p className="muted panel__note">{note}</p>}
      </div>
      <ErrorBox error={error} />
      <div className="panel__field">
        <span className="panel__label">Run history</span>
        {workflowId === null ? <p className="muted">No runs yet.</p> : <RunHistory workflowId={workflowId} onOpenRun={onOpenRun} />}
      </div>
    </div>
  );
}
