import { badgeText, nodeBadges, timeline } from './lib/runState.js';
import { labelOf } from './lib/nodeCatalog.js';

const formatTime = (iso) => new Date(iso).toLocaleTimeString();

function timeOrDash(iso) {
  return iso ? new Date(iso).toLocaleString() : '—';
}

function errorLine(error) {
  if (!error) return null;
  return `${error.name ?? 'Error'}: ${error.message ?? ''}`;
}

function Json({ value }) {
  if (value === null || value === undefined) return <p className="muted">—</p>;
  return <pre className="details__json">{JSON.stringify(value, null, 2)}</pre>;
}

function LogLines({ lines, showNode }) {
  if (lines.length === 0) return <p className="muted">No log lines.</p>;
  return (
    <ul className="log-lines">
      {lines.map((line, index) => (
        <li key={index} className={`log-line log-line--${line.level}`}>
          <span className="log-line__time">{formatTime(line.at)}</span>
          {showNode && <span className="log-line__node">{line.nodeId ?? 'run'}</span>}
          <span className="log-line__message">{line.message}</span>
          {line.preview && <code className="log-line__preview">{line.preview}</code>}
        </li>
      ))}
    </ul>
  );
}

function Field({ label, children }) {
  return (
    <div className="details__field">
      <span className="panel__label">{label}</span>
      <div>{children}</div>
    </div>
  );
}

function SkippedNote({ count }) {
  if (!count) return null;
  return <p className="muted">{count} earlier lines not shown.</p>;
}

function RunSummary({ state, payloads }) {
  const { run } = state;
  return (
    <div className="panel__body">
      <Field label="Status">{run.status}</Field>
      <Field label="Trigger">{run.trigger ?? 'manual'}</Field>
      <Field label="Started">{timeOrDash(run.startedAt)}</Field>
      <Field label="Finished">{timeOrDash(run.finishedAt)}</Field>
      {run.error && <Field label="Error">{errorLine(run.error)}</Field>}
      <Field label="Run input">{payloads === null ? <p className="muted">Loading…</p> : <Json value={payloads.input} />}</Field>
      <Field label="Timeline">
        <SkippedNote count={run.skippedLogs} />
        <LogLines lines={timeline(state)} showNode />
      </Field>
    </div>
  );
}

function NodeSummary({ node, meta, payloads }) {
  const { badges } = nodeBadges(node, meta);
  const payload = payloads?.nodes.get(node.nodeId) ?? null;
  return (
    <div className="panel__body">
      <div className="panel__type">{labelOf(node.type)}</div>
      <div className="details__title">{node.nodeId}</div>
      <Field label="State">
        {node.state}
        {badges.length > 0 && ` · ${badges.map((badge) => badgeText(badge, formatTime)).join(' · ')}`}
      </Field>
      <Field label="Queued">{timeOrDash(node.queuedAt)}</Field>
      <Field label="Started">{timeOrDash(node.startedAt)}</Field>
      <Field label="Finished">{timeOrDash(node.finishedAt)}</Field>
      {node.error && <Field label="Error">{errorLine(node.error)}</Field>}
      {node.lastError && <Field label="Last error">{errorLine(node.lastError)}</Field>}
      <Field label="Log">
        <SkippedNote count={node.skippedLogs} />
        <LogLines lines={node.logs} showNode={false} />
      </Field>
      <p className="muted">Input and output are loaded when the run opens and when it ends.</p>
      <Field label="Input">{payloads === null ? <p className="muted">Loading…</p> : <Json value={payload?.input} />}</Field>
      <Field label="Output">{payloads === null ? <p className="muted">Loading…</p> : <Json value={payload?.output} />}</Field>
    </div>
  );
}

export function RunDetails({ state, meta, payloads, selectedId }) {
  if (state.run === null) return <p className="muted">Waiting for the run state…</p>;
  const node = selectedId === null ? null : state.nodes.find((candidate) => candidate.nodeId === selectedId);
  if (!node) return <RunSummary state={state} payloads={payloads} />;
  return <NodeSummary node={node} meta={meta.get(node.nodeId)} payloads={payloads} />;
}
