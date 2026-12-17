import { useState } from 'react';
import { WEBHOOK_SECRET_HEADER, webhookPath } from './api.js';
import { configText } from './lib/editGraph.js';
import { catalogEntry, labelOf } from './lib/nodeCatalog.js';

function IdField({ nodeId, onRename }) {
  const [text, setText] = useState(nodeId);
  const [reason, setReason] = useState(null);

  function commit() {
    const result = onRename(nodeId, text);
    setReason(result.ok ? null : result.reason);
  }

  function onKeyDown(event) {
    if (event.key === 'Enter') {
      event.preventDefault();
      commit();
    } else if (event.key === 'Escape') {
      setText(nodeId);
      setReason(null);
    }
  }

  return (
    <label className="panel__field">
      <span className="panel__label">Id</span>
      <input
        className="panel__input"
        value={text}
        onChange={(event) => setText(event.target.value)}
        onBlur={commit}
        onKeyDown={onKeyDown}
        spellCheck={false}
      />
      {reason && <span className="panel__error">{reason}</span>}
    </label>
  );
}

function WebhookInfo({ workflowId, dirty }) {
  if (workflowId === null) {
    return <p className="muted">Save the workflow to get its webhook URL.</p>;
  }
  return (
    <div className="panel__webhook">
      <span className="panel__label">Webhook URL</span>
      <code className="panel__code">POST {window.location.origin + webhookPath(workflowId)}</code>
      <span className="muted">
        Send the secret from the config in the {WEBHOOK_SECRET_HEADER} header, and a JSON object as the body.
      </span>
      {dirty && <span className="panel__warning">Unsaved changes: calls use the saved workflow.</span>}
    </div>
  );
}

export function NodePanel({ node, workflowId, dirty, draft, onRename, onDescriptionChange, onConfigTextChange }) {
  const [text, setText] = useState(() => draft?.text ?? configText(node.data.config));
  const entry = catalogEntry(node.data.nodeType);

  function onConfigChange(event) {
    setText(event.target.value);
    onConfigTextChange(node.id, event.target.value);
  }

  return (
    <div className="panel__body">
      <div className="panel__type">{labelOf(node.data.nodeType)}</div>
      {entry?.note && <p className="muted panel__note">{entry.note}</p>}
      <IdField nodeId={node.id} onRename={onRename} />
      <label className="panel__field">
        <span className="panel__label">Description</span>
        <textarea
          className="panel__input"
          rows={2}
          value={node.data.description ?? ''}
          onChange={(event) => onDescriptionChange(node.id, event.target.value)}
        />
      </label>
      <label className="panel__field">
        <span className="panel__label">Config (JSON)</span>
        <textarea
          className={draft ? 'panel__input panel__config panel__input--bad' : 'panel__input panel__config'}
          rows={12}
          value={text}
          onChange={onConfigChange}
          spellCheck={false}
        />
        {draft && (
          <ul className="panel__errors">
            {draft.errors.map((error) => (
              <li key={error}>{error}</li>
            ))}
          </ul>
        )}
      </label>
      {node.data.nodeType === 'webhook' && <WebhookInfo workflowId={workflowId} dirty={dirty} />}
    </div>
  );
}
