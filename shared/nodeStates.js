
export const NodeState = Object.freeze({
  PENDING: 'pending',
  RUNNING: 'running',
  SUCCESS: 'success',
  FAILED: 'failed',
  SKIPPED: 'skipped',
});

const ALLOWED_MOVES = Object.freeze({
  pending: Object.freeze(['running', 'skipped']),
  running: Object.freeze(['success', 'failed']),
  success: Object.freeze([]),
  failed: Object.freeze([]),
  skipped: Object.freeze([]),
});

const FINAL_STATES = new Set([NodeState.SUCCESS, NodeState.FAILED, NodeState.SKIPPED]);

export function isFinal(state) {
  return FINAL_STATES.has(state);
}

export class IllegalTransitionError extends Error {
  constructor(from, to) {
    super(`Illegal node state move: "${from}" -> "${to}"`);
    this.name = 'IllegalTransitionError';
    this.from = from;
    this.to = to;
  }
}

export function transition(from, to) {
  const allowed = Object.hasOwn(ALLOWED_MOVES, from) ? ALLOWED_MOVES[from] : [];
  if (!allowed.includes(to)) throw new IllegalTransitionError(from, to);
  return to;
}
