import { ErrorBox } from './ErrorBox.jsx';

function statusText({ saving, dirty, savedOnce }) {
  if (saving) return 'Saving…';
  if (dirty) return 'Unsaved changes';
  return savedOnce ? 'Saved' : 'Not saved yet';
}

export function Toolbar({ name, onNameChange, onSave, saving, dirty, savedOnce, error, cycle, blockedReason }) {
  return (
    <div className="toolbar">
      <div className="toolbar__row">
        <input
          className="toolbar__name"
          value={name}
          onChange={(event) => onNameChange(event.target.value)}
          aria-label="Workflow name"
          maxLength={100}
        />
        <button type="button" className="button button--primary" onClick={onSave} disabled={saving || blockedReason !== null}>
          Save
        </button>
        <span className={dirty ? 'toolbar__status toolbar__status--dirty' : 'toolbar__status'}>
          {statusText({ saving, dirty, savedOnce })}
        </span>
      </div>
      {blockedReason !== null && <div className="toolbar__blocked">Save is blocked: {blockedReason}</div>}
      {cycle.length > 0 && (
        <div className="toolbar__cycle">Cycle: {[...cycle, cycle[0]].join(' -> ')} (the server will reject it on save)</div>
      )}
      <ErrorBox error={error} />
    </div>
  );
}
