import { describe, it, expect } from 'vitest';
import {
  MAX_LOGS,
  initialRunState,
  applyEvent,
  timeline,
  delayDueAt,
  attemptLabel,
  nodeBadges,
  streamStatus,
  EVENT_SOURCE_CLOSED,
  badgeText,
  durationText,
  initialStreamState,
  streamReducer,
} from '../../client/src/lib/runState.js';
import { openingEvents, diffRunState } from '../../server/services/runEvents.js';
import { MAX_LOGS as SERVER_MAX_LOGS } from '../../server/models/logEntry.js';

const T0 = Date.parse('2026-12-16T10:00:00.000Z');
const at = (seconds) => new Date(T0 + seconds * 1000);
const line = (seconds, message, level = 'info', extra = {}) => ({ at: at(seconds), level, message, ...extra });
const onWire = (value) => JSON.parse(JSON.stringify(value));

function written(lines) {
  return { logs: lines.slice(-SERVER_MAX_LOGS), logCount: lines.length };
}

function serverNode(nodeId, type, lines = [], fields = {}) {
  return {
    nodeId,
    type,
    state: 'pending',
    branch: null,
    attempts: 0,
    recoveries: 0,
    queuedAt: null,
    startedAt: null,
    finishedAt: null,
    error: null,
    lastError: null,
    ...written(lines),
    ...fields,
  };
}

function serverState(runLines, runFields, nodes) {
  return {
    run: {
      id: 'r1',
      workflowId: 'w1',
      status: 'running',
      trigger: 'manual',
      error: null,
      startedAt: at(0),
      finishedAt: null,
      ...written(runLines),
      ...runFields,
    },
    nodes,
  };
}

function applyAll(state, events) {
  return onWire(events).reduce(applyEvent, state);
}

function freshFrom(serverStateValue) {
  return applyAll(initialRunState(), openingEvents(serverStateValue));
}

function scenario() {
  const runStart = [line(0, 'run started (trigger: manual)')];
  const start = [line(0, 'queued'), line(1, 'attempt 1 of 4 started'), line(2, 'success', 'info', { preview: '{"n":1}' })];
  const flaky = [
    line(2, 'queued'),
    line(3, 'attempt 1 of 4 started'),
    line(4, 'attempt 1 of 4 failed, retrying: Error: boom', 'warn'),
    line(5, 'attempt 2 of 4 started'),
    line(6, 'success', 'info', { preview: '{"n":1}' }),
  ];
  const noise = Array.from({ length: 228 }, (_, i) => line(7 + i / 1000, `tick ${i}`));
  const wait = [line(6, 'queued, waits 5000 ms'), ...noise, line(12, 'attempt 1 of 4 started'), line(12.5, 'success')];
  const check = [line(12.5, 'queued'), line(13, 'attempt 1 of 4 started'), line(14, 'success', 'info', { preview: '{"n":1}' })];

  const s0 = serverState(runStart, {}, [
    serverNode('start', 'manual', start.slice(0, 1), { queuedAt: at(0) }),
    serverNode('flaky', 'flaky'),
    serverNode('wait', 'delay'),
    serverNode('check', 'conditional'),
  ]);
  const s1 = serverState(runStart, {}, [
    serverNode('start', 'manual', start.slice(0, 2), { state: 'running', queuedAt: at(0), startedAt: at(1) }),
    serverNode('flaky', 'flaky'),
    serverNode('wait', 'delay'),
    serverNode('check', 'conditional'),
  ]);
  const startDone = serverNode('start', 'manual', start, {
    state: 'success',
    attempts: 1,
    queuedAt: at(0),
    startedAt: at(1),
    finishedAt: at(2),
  });
  const s2 = serverState(runStart, {}, [
    startDone,
    serverNode('flaky', 'flaky', flaky.slice(0, 2), { state: 'running', queuedAt: at(2), startedAt: at(3) }),
    serverNode('wait', 'delay'),
    serverNode('check', 'conditional'),
  ]);
  const s3 = serverState(runStart, {}, [
    startDone,
    serverNode('flaky', 'flaky', flaky.slice(0, 3), {
      state: 'running',
      attempts: 1,
      queuedAt: at(2),
      startedAt: at(3),
      lastError: { name: 'Error', message: 'boom' },
    }),
    serverNode('wait', 'delay'),
    serverNode('check', 'conditional'),
  ]);
  const flakyDone = serverNode('flaky', 'flaky', flaky, {
    state: 'success',
    attempts: 2,
    queuedAt: at(2),
    startedAt: at(5),
    finishedAt: at(6),
  });
  delete flakyDone.lastError;
  const s4 = serverState(runStart, {}, [
    startDone,
    flakyDone,
    serverNode('wait', 'delay', wait.slice(0, 1), { queuedAt: at(6) }),
    serverNode('check', 'conditional'),
  ]);
  const s5 = serverState([...runStart, line(14, 'run success')], { status: 'success', finishedAt: at(14) }, [
    startDone,
    flakyDone,
    serverNode('wait', 'delay', wait, { state: 'success', attempts: 1, queuedAt: at(6), startedAt: at(12), finishedAt: at(12.5) }),
    serverNode('check', 'conditional', check, {
      state: 'success',
      branch: 'true',
      attempts: 1,
      queuedAt: at(12.5),
      startedAt: at(13),
      finishedAt: at(14),
    }),
  ]);
  return [s0, s1, s2, s3, s4, s5];
}

function replay(states) {
  const events = [...openingEvents(states[0])];
  for (let i = 1; i < states.length; i += 1) events.push(...diffRunState(states[i - 1], states[i]));
  return applyAll(initialRunState(), events);
}

describe('applyEvent: replaying the stream equals the stored state', () => {
  it('the client keeps the same newest lines as the server', () => {
    expect(MAX_LOGS).toBe(SERVER_MAX_LOGS);
  });

  it('snapshot, node, run and end events give exactly the final snapshot (logs, fields, skipped counts)', () => {
    const states = scenario();
    const replayed = replay(states);
    const fresh = freshFrom(states.at(-1));

    expect(replayed).toEqual(fresh);
    expect(replayed.ended).toBe(true);
    expect(replayed.run.status).toBe('success');
    expect(replayed.run.logs.map((entry) => entry.message)).toEqual(['run started (trigger: manual)', 'run success']);

    const waitNode = replayed.nodes.find((node) => node.nodeId === 'wait');
    expect(waitNode.logs).toHaveLength(MAX_LOGS);
    expect(waitNode.logCount).toBe(231);
    expect(waitNode.skippedLogs).toBe(131);
    expect(waitNode.logs).toEqual(onWire(states.at(-1).nodes[2].logs));
  });

  it('a field that goes missing on the server arrives as null and is stored as null', () => {
    const states = scenario();
    const events = onWire(diffRunState(states[3], states[4]));
    const flakyEvent = events.find((event) => event.event === 'node' && event.data.nodeId === 'flaky');
    expect(flakyEvent.data.changes.lastError).toBeNull();

    const afterRetry = replay(states.slice(0, 4));
    expect(afterRetry.nodes[1].lastError).toEqual({ name: 'Error', message: 'boom' });
    const after = applyAll(afterRetry, diffRunState(states[3], states[4]));
    expect(after.nodes[1].lastError).toBeNull();
  });

  it('many small polls: the client drops the oldest lines past 100 and counts them as skipped', () => {
    const lines = [];
    const states = [];
    for (let poll = 0; poll <= 12; poll += 1) {
      states.push(serverState([line(0, 'run started (trigger: manual)')], {}, [serverNode('start', 'manual', [...lines])]));
      for (let i = 0; i < 10; i += 1) lines.push(line(poll + i / 100, `line ${poll}-${i}`));
    }
    const replayed = replay(states);
    expect(replayed).toEqual(freshFrom(states.at(-1)));
    expect(replayed.nodes[0].logs).toHaveLength(100);
    expect(replayed.nodes[0].logCount).toBe(120);
    expect(replayed.nodes[0].skippedLogs).toBe(20);
    expect(replayed.nodes[0].logs[0].message).toBe('line 2-0');
  });

  it('a reconnect: the fresh snapshot replaces the state, and later events continue from it', () => {
    const states = scenario();
    const beforeDrop = replay(states.slice(0, 3));
    const reconnected = applyAll(beforeDrop, openingEvents(states[4]));
    expect(reconnected).toEqual(freshFrom(states[4]));

    const finished = applyAll(reconnected, diffRunState(states[4], states[5]));
    expect(finished).toEqual(freshFrom(states[5]));
  });

  it('a finished run opens with snapshot then end', () => {
    const states = scenario();
    const events = onWire(openingEvents(states[5]));
    expect(events.map((event) => event.event)).toEqual(['snapshot', 'end']);
    const state = events.reduce(applyEvent, initialRunState());
    expect(state.ended).toBe(true);
    expect(state.run.status).toBe('success');
  });
});

describe('applyEvent: edge cases', () => {
  const snapshot = () =>
    onWire(openingEvents(serverState([line(0, 'run started (trigger: manual)')], {}, [serverNode('start', 'manual')])))[0];

  it('events before the first snapshot are ignored', () => {
    const initial = initialRunState();
    expect(applyEvent(initial, { event: 'node', data: { nodeId: 'start', changes: { state: 'running' }, logs: [] } })).toBe(initial);
    expect(applyEvent(initial, { event: 'run', data: { changes: { status: 'success' }, logs: [] } })).toBe(initial);
    expect(applyEvent(initial, { event: 'end', data: { status: 'success' } })).toBe(initial);
  });

  it('a node event for a node the client does not have starts from the pending default', () => {
    const state = applyEvent(initialRunState(), snapshot());
    const next = applyEvent(state, {
      event: 'node',
      data: { nodeId: 'late', changes: { state: 'skipped' }, logs: [{ at: '2026-12-16T10:00:01.000Z', level: 'info', message: 'skipped' }] },
    });
    expect(next.nodes.map((node) => node.nodeId)).toEqual(['start', 'late']);
    expect(next.nodes[1]).toMatchObject({ state: 'skipped', attempts: 0, queuedAt: null, logCount: 1, skippedLogs: 0 });
  });

  it('a run event sets a field to null; end sets the status and ended', () => {
    let state = applyEvent(initialRunState(), snapshot());
    state = applyEvent(state, { event: 'run', data: { changes: { error: { name: 'Error', message: 'x' } }, logs: [] } });
    expect(state.run.error).toEqual({ name: 'Error', message: 'x' });
    state = applyEvent(state, { event: 'run', data: { changes: { error: null }, logs: [] } });
    expect(state.run.error).toBeNull();
    state = applyEvent(state, { event: 'end', data: { status: 'failed' } });
    expect(state.run.status).toBe('failed');
    expect(state.ended).toBe(true);
  });

  it('never changes the state it is given', () => {
    const state = applyEvent(initialRunState(), snapshot());
    const copy = structuredClone(state);
    applyEvent(state, { event: 'node', data: { nodeId: 'start', changes: { state: 'running' }, logs: [{ at: 'x', level: 'info', message: 'm' }] } });
    applyEvent(state, { event: 'end', data: { status: 'success' } });
    expect(state).toEqual(copy);
  });
});

describe('timeline', () => {
  it('joins run and node lines, tagged with the node id, ordered by time', () => {
    const states = scenario();
    const lines = timeline(replay(states.slice(0, 4)));
    expect(lines.map((entry) => [entry.nodeId, entry.message])).toEqual([
      [null, 'run started (trigger: manual)'],
      ['start', 'queued'],
      ['start', 'attempt 1 of 4 started'],
      ['start', 'success'],
      ['flaky', 'queued'],
      ['flaky', 'attempt 1 of 4 started'],
      ['flaky', 'attempt 1 of 4 failed, retrying: Error: boom'],
    ]);
    expect(lines[3].preview).toBe('{"n":1}');
    expect(Object.keys(lines[0]).sort()).toEqual(['at', 'level', 'message', 'nodeId']);
  });

  it('compares times, not text, and keeps the server order for equal times', () => {
    const state = {
      run: { logs: [{ at: '2026-12-16T10:00:01.000Z', message: 'run' }] },
      nodes: [
        { nodeId: 'a', logs: [{ at: '2026-12-16T10:00:01.000Z', message: 'a-same' }, { at: '2026-12-16T10:00:09.000Z', message: 'a-9s' }] },
        { nodeId: 'b', logs: [{ at: '2026-12-16T10:00:10.000Z', message: 'b-10s' }, { at: '2026-12-16T10:00:01.000Z', message: 'b-same' }] },
      ],
    };
    expect(timeline(state).map((entry) => entry.message)).toEqual(['run', 'a-same', 'b-same', 'a-9s', 'b-10s']);
  });

  it('is empty before the snapshot', () => {
    expect(timeline(initialRunState())).toEqual([]);
  });
});

describe('delayDueAt', () => {
  const waiting = { state: 'pending', queuedAt: '2026-12-16T10:00:00.000Z' };

  it('queuedAt + ms while the Delay waits', () => {
    expect(delayDueAt(waiting, 5000)).toBe('2026-12-16T10:00:05.000Z');
  });

  it('null when not waiting, not queued, or no positive ms', () => {
    expect(delayDueAt({ ...waiting, state: 'running' }, 5000)).toBeNull();
    expect(delayDueAt({ ...waiting, queuedAt: null }, 5000)).toBeNull();
    expect(delayDueAt(waiting, 0)).toBeNull();
    expect(delayDueAt(waiting, undefined)).toBeNull();
    expect(delayDueAt({ ...waiting, queuedAt: 'not a date' }, 5000)).toBeNull();
  });
});

describe('attemptLabel', () => {
  const logs = (...messages) => messages.map((message) => ({ at: '2026-12-16T10:00:00.000Z', level: 'info', message }));

  it('the latest "attempt N of M started" line', () => {
    expect(attemptLabel({ logs: logs('queued', 'attempt 1 of 4 started') })).toBe('attempt 1 of 4');
    expect(attemptLabel({ logs: logs('attempt 1 of 4 started', 'attempt 1 of 4 failed, retrying: Error: x', 'attempt 2 of 4 started', 'success') })).toBe(
      'attempt 2 of 4',
    );
  });

  it('after a recovery retry it reads the worker\'s own new count, not the attempts field', () => {
    const node = {
      attempts: 4,
      logs: logs('attempt 4 of 4 started', 'recovery: retrying the failed job (1 of 3)', 'attempt 1 of 4 started'),
    };
    expect(attemptLabel(node)).toBe('attempt 1 of 4');
  });

  it('no line, no label; other lines that mention attempts do not count', () => {
    expect(attemptLabel({ logs: [] })).toBeNull();
    expect(attemptLabel({ logs: logs('queued', 'skipped', 'attempt 1 of 4 failed, retrying: Error: x') })).toBeNull();
  });
});

describe('nodeBadges', () => {
  const logs = [{ at: '2026-12-16T10:00:01.000Z', level: 'info', message: 'attempt 2 of 4 started' }];
  const base = { state: 'pending', queuedAt: null, lastError: null, recoveries: 0, branch: null, logs: [] };

  it('the state class for every state', () => {
    for (const state of ['pending', 'running', 'success', 'failed', 'skipped']) {
      expect(nodeBadges({ ...base, state }).stateClass).toBe(`run-node--${state}`);
    }
  });

  it('queued, or waits until for a Delay', () => {
    const queued = { ...base, queuedAt: '2026-12-16T10:00:00.000Z' };
    expect(nodeBadges(queued).badges).toEqual([{ kind: 'queued' }]);
    expect(nodeBadges(queued, { delayMs: 5000 }).badges).toEqual([{ kind: 'waits', until: '2026-12-16T10:00:05.000Z' }]);
    expect(nodeBadges(base).badges).toEqual([]);
  });

  it('attempt label, retrying, recovered and the picked branch', () => {
    expect(nodeBadges({ ...base, state: 'running', logs, lastError: { name: 'Error', message: 'x' } }).badges).toEqual([
      { kind: 'attempt', text: 'attempt 2 of 4' },
      { kind: 'retrying' },
    ]);
    expect(nodeBadges({ ...base, state: 'success', logs, recoveries: 2, branch: 'false' }).badges).toEqual([
      { kind: 'attempt', text: 'attempt 2 of 4' },
      { kind: 'recovered', count: 2 },
      { kind: 'branch', branch: 'false' },
    ]);
    expect(nodeBadges({ ...base, state: 'skipped', logs }).badges).toEqual([]);
  });
});

describe('streamStatus', () => {
  it('open is live; an error while the browser retries is reconnecting; a closed source is stopped', () => {
    expect(streamStatus('connecting', { type: 'open' })).toBe('live');
    expect(streamStatus('live', { type: 'error', readyState: 0 })).toBe('reconnecting');
    expect(streamStatus('reconnecting', { type: 'open' })).toBe('live');
    expect(streamStatus('live', { type: 'error', readyState: EVENT_SOURCE_CLOSED })).toBe('stopped');
    expect(streamStatus('live', { type: 'end' })).toBe('ended');
  });

  it('after end nothing changes it', () => {
    expect(streamStatus('ended', { type: 'error', readyState: 0 })).toBe('ended');
    expect(streamStatus('ended', { type: 'open' })).toBe('ended');
  });
});

describe('badgeText', () => {
  const formatTime = (iso) => `[${iso}]`;

  it('every badge kind', () => {
    expect(badgeText({ kind: 'queued' }, formatTime)).toBe('queued');
    expect(badgeText({ kind: 'waits', until: '2026-12-16T10:00:05.000Z' }, formatTime)).toBe('waits until [2026-12-16T10:00:05.000Z]');
    expect(badgeText({ kind: 'attempt', text: 'attempt 2 of 4' }, formatTime)).toBe('attempt 2 of 4');
    expect(badgeText({ kind: 'retrying' }, formatTime)).toBe('retrying');
    expect(badgeText({ kind: 'recovered', count: 2 }, formatTime)).toBe('recovered ×2');
    expect(badgeText({ kind: 'branch', branch: 'true' }, formatTime)).toBe('branch: true');
    expect(badgeText({ kind: 'unknown' }, formatTime)).toBe('');
  });

  it('every badge nodeBadges can give has a text', () => {
    const node = {
      state: 'running',
      queuedAt: null,
      lastError: { name: 'Error', message: 'x' },
      recoveries: 1,
      branch: null,
      logs: [{ at: '2026-12-16T10:00:00.000Z', level: 'info', message: 'attempt 1 of 4 started' }],
    };
    for (const badge of nodeBadges(node).badges) expect(badgeText(badge, formatTime)).not.toBe('');
  });
});

describe('durationText', () => {
  const start = '2026-12-16T10:00:00.000Z';
  const after = (ms) => new Date(Date.parse(start) + ms).toISOString();

  it('milliseconds, seconds, minutes', () => {
    expect(durationText(start, after(850))).toBe('850 ms');
    expect(durationText(start, after(12_345))).toBe('12.3 s');
    expect(durationText(start, after(59_999))).toBe('59.9 s');
    expect(durationText(start, after(125_400))).toBe('2 min 5 s');
  });

  it('null while running or for bad times', () => {
    expect(durationText(start, null)).toBeNull();
    expect(durationText(null, after(5))).toBeNull();
    expect(durationText(start, 'not a date')).toBeNull();
    expect(durationText(after(10), start)).toBeNull();
  });
});

describe('streamReducer', () => {
  const states = () => scenario();

  it('starts connecting with no run', () => {
    expect(initialStreamState()).toEqual({ run: initialRunState(), status: 'connecting' });
  });

  it('events go through applyEvent; signals through streamStatus; end ends the status', () => {
    const [s0, , , , s4, s5] = states();
    let state = initialStreamState();
    state = streamReducer(state, { type: 'signal', signal: { type: 'open' } });
    expect(state.status).toBe('live');
    for (const { event, data } of onWire(openingEvents(s0))) state = streamReducer(state, { type: 'event', event, data });
    for (const { event, data } of onWire(diffRunState(s0, s4))) state = streamReducer(state, { type: 'event', event, data });
    expect(state.status).toBe('live');
    expect(state.run).toEqual(freshFrom(s4));

    for (const { event, data } of onWire(diffRunState(s4, s5))) state = streamReducer(state, { type: 'event', event, data });
    expect(state.status).toBe('ended');
    expect(state.run).toEqual(freshFrom(s5));
    expect(streamReducer(state, { type: 'signal', signal: { type: 'error', readyState: 0 } }).status).toBe('ended');
  });

  it('a reconnect: error, then open, then the fresh snapshot replaces the run', () => {
    const [s0, s1, , , s4] = states();
    let state = initialStreamState();
    for (const { event, data } of onWire([...openingEvents(s0), ...diffRunState(s0, s1)])) {
      state = streamReducer(state, { type: 'event', event, data });
    }
    state = streamReducer(state, { type: 'signal', signal: { type: 'error', readyState: 0 } });
    expect(state.status).toBe('reconnecting');
    state = streamReducer(state, { type: 'signal', signal: { type: 'open' } });
    const [snapshot] = onWire(openingEvents(s4));
    state = streamReducer(state, { type: 'event', ...snapshot });
    expect(state).toEqual({ run: freshFrom(s4), status: 'live' });
  });

  it('a closed source is stopped; nothing that changes nothing makes a new state', () => {
    const state = initialStreamState();
    expect(streamReducer(state, { type: 'signal', signal: { type: 'error', readyState: EVENT_SOURCE_CLOSED } }).status).toBe('stopped');
    expect(streamReducer(state, { type: 'event', event: 'end', data: { status: 'success' } })).toBe(state);
    expect(streamReducer(state, { type: 'other' })).toBe(state);
  });
});
