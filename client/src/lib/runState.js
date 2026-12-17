export const MAX_LOGS = 100;

const NODE_FIELDS = Object.freeze([
  'state',
  'branch',
  'attempts',
  'recoveries',
  'queuedAt',
  'startedAt',
  'finishedAt',
  'error',
  'lastError',
]);

const RUN_FIELDS = Object.freeze(['status', 'error', 'finishedAt']);

const ATTEMPT_STARTED = /^attempt (\d+) of (\d+) started$/;

export function initialRunState() {
  return { run: null, nodes: [], ended: false };
}

function withLogs(doc, logs, logCount) {
  const kept = logs.length > MAX_LOGS ? logs.slice(logs.length - MAX_LOGS) : logs;
  return { ...doc, logs: kept, logCount, skippedLogs: logCount - kept.length };
}

function normalize(doc, fields) {
  const normalized = { ...doc };
  for (const field of fields) normalized[field] = doc[field] ?? null;
  const logs = Array.isArray(doc.logs) ? doc.logs : [];
  const logCount = Number.isInteger(doc.logCount) ? Math.max(doc.logCount, logs.length) : logs.length;
  return withLogs(normalized, logs, logCount);
}

function pendingNode(nodeId) {
  return normalize(
    { nodeId, state: 'pending', attempts: 0, recoveries: 0, logs: [], logCount: 0 },
    NODE_FIELDS,
  );
}

function merge(doc, data) {
  const changed = { ...doc, ...(data.changes ?? {}) };
  const lines = Array.isArray(data.logs) ? data.logs : [];
  const skipped = Number.isInteger(data.skippedLogs) && data.skippedLogs > 0 ? data.skippedLogs : 0;
  return withLogs(changed, [...doc.logs, ...lines], doc.logCount + lines.length + skipped);
}

export function applyEvent(state, { event, data }) {
  if (event === 'snapshot') {
    return {
      run: normalize(data.run, RUN_FIELDS),
      nodes: data.nodes.map((node) => normalize(node, NODE_FIELDS)),
      ended: false,
    };
  }
  if (state.run === null) return state;

  if (event === 'node') {
    const exists = state.nodes.some((node) => node.nodeId === data.nodeId);
    const nodes = exists ? state.nodes : [...state.nodes, pendingNode(data.nodeId)];
    return { ...state, nodes: nodes.map((node) => (node.nodeId === data.nodeId ? merge(node, data) : node)) };
  }
  if (event === 'run') return { ...state, run: merge(state.run, data) };
  if (event === 'end') return { ...state, run: { ...state.run, status: data.status }, ended: true };
  return state;
}

export function timeline(state) {
  if (state.run === null) return [];
  const sources = [
    { nodeId: null, logs: state.run.logs },
    ...state.nodes.map((node) => ({ nodeId: node.nodeId, logs: node.logs })),
  ];
  const lines = [];
  for (const { nodeId, logs } of sources) {
    for (const line of logs) lines.push({ ...line, nodeId, order: lines.length });
  }
  lines.sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.order - b.order);
  return lines.map(({ order, ...line }) => line);
}

export function delayDueAt(node, delayMs) {
  if (node.state !== 'pending' || !node.queuedAt) return null;
  if (!Number.isInteger(delayMs) || delayMs <= 0) return null;
  const queued = Date.parse(node.queuedAt);
  if (Number.isNaN(queued)) return null;
  return new Date(queued + delayMs).toISOString();
}

export function attemptLabel(node) {
  for (let i = node.logs.length - 1; i >= 0; i -= 1) {
    const match = ATTEMPT_STARTED.exec(node.logs[i].message);
    if (match) return `attempt ${match[1]} of ${match[2]}`;
  }
  return null;
}

export function nodeBadges(node, meta = {}) {
  const badges = [];
  if (node.state === 'pending' && node.queuedAt) {
    const until = delayDueAt(node, meta.delayMs);
    badges.push(until === null ? { kind: 'queued' } : { kind: 'waits', until });
  }
  if (node.state === 'running' || node.state === 'success' || node.state === 'failed') {
    const text = attemptLabel(node);
    if (text !== null) badges.push({ kind: 'attempt', text });
  }
  if (node.state === 'running' && node.lastError) badges.push({ kind: 'retrying' });
  if (node.recoveries > 0) badges.push({ kind: 'recovered', count: node.recoveries });
  if (node.state === 'success' && node.branch !== null && node.branch !== undefined) {
    badges.push({ kind: 'branch', branch: node.branch });
  }
  return { stateClass: `run-node--${node.state}`, badges };
}

export function badgeText(badge, formatTime) {
  switch (badge.kind) {
    case 'queued':
      return 'queued';
    case 'waits':
      return `waits until ${formatTime(badge.until)}`;
    case 'attempt':
      return badge.text;
    case 'retrying':
      return 'retrying';
    case 'recovered':
      return `recovered ×${badge.count}`;
    case 'branch':
      return `branch: ${badge.branch}`;
    default:
      return '';
  }
}

export function durationText(startedAt, finishedAt) {
  if (!startedAt || !finishedAt) return null;
  const ms = Date.parse(finishedAt) - Date.parse(startedAt);
  if (!Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(Math.floor(ms / 100) / 10).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)} min ${Math.floor((ms % 60_000) / 1000)} s`;
}

export const EVENT_SOURCE_CLOSED = 2;

export function streamStatus(previous, signal) {
  if (previous === 'ended') return previous;
  if (signal.type === 'end') return 'ended';
  if (signal.type === 'open') return 'live';
  if (signal.type === 'error') return signal.readyState === EVENT_SOURCE_CLOSED ? 'stopped' : 'reconnecting';
  return previous;
}

export function initialStreamState() {
  return { run: initialRunState(), status: 'connecting' };
}

export function streamReducer(state, action) {
  if (action.type === 'event') {
    const run = applyEvent(state.run, { event: action.event, data: action.data });
    const status = action.event === 'end' && run !== state.run ? streamStatus(state.status, { type: 'end' }) : state.status;
    return run === state.run && status === state.status ? state : { run, status };
  }
  if (action.type === 'signal') {
    const status = streamStatus(state.status, action.signal);
    return status === state.status ? state : { ...state, status };
  }
  return state;
}
