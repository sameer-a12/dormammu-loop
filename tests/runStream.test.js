import { describe, it, expect, vi, afterEach } from 'vitest';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import mongoose from 'mongoose';
import { createApp } from '../server/app.js';
import { Run } from '../server/models/run.js';
import { NodeRun } from '../server/models/nodeRun.js';
import { logEntry, pushLog } from '../server/models/logEntry.js';
import { createWorkflow } from '../server/services/workflowService.js';
import { startRun } from '../server/services/runService.js';
import { addNodeJob } from '../server/queue.js';
import { openStream, createStreamSet } from '../server/sse.js';
import { useMemoryMongo } from './helpers/memoryMongo.js';
import { useRedis } from './helpers/redis.js';
import { useTestWorker } from './helpers/runs.js';
import { testServices } from './helpers/fixtures.js';

useMemoryMongo();
const redis = useRedis();
const worker = useTestWorker(redis, { services: testServices() });

const FRAME_TIMEOUT_MS = 3000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const idleQueue = () => ({ add: vi.fn() });

const chain = {
  name: 'stream chain',
  nodes: [
    { id: 'start', type: 'manual' },
    { id: 'a', type: 'transform', config: { set: { a: true } } },
    { id: 'b', type: 'transform', config: { set: { b: true } } },
  ],
  edges: [
    { source: 'start', target: 'a' },
    { source: 'a', target: 'b' },
  ],
};

let servers = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const { server, streams } of servers) {
    await streams.closeAll();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  servers = [];
});

async function startApp({ pollMs = 20, heartbeatMs = 60_000 } = {}) {
  const streams = createStreamSet();
  const app = createApp({ queue: worker.queue, triggerQueue: worker.triggerQueue, streams, pollMs, heartbeatMs });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push({ server, streams });
  return { base: `http://127.0.0.1:${server.address().port}`, streams };
}

async function idleRun(workflow = chain) {
  const saved = await createWorkflow(workflow);
  const { run } = await startRun(String(saved._id), { orderId: 'A1' }, { queue: idleQueue() });
  return String(run._id);
}

function parseFrame(raw) {
  const frame = { raw, event: null, data: undefined, comments: [] };
  for (const line of raw.split('\n')) {
    if (line.startsWith(':')) frame.comments.push(line.slice(1).trim());
    else if (line.startsWith('event: ')) frame.event = line.slice(7);
    else if (line.startsWith('data: ')) frame.data = JSON.parse(line.slice(6));
  }
  return frame;
}

async function openEvents(url, { signal } = {}) {
  const res = await fetch(url, { signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  async function next() {
    for (;;) {
      const end = buffer.indexOf('\n\n');
      if (end >= 0) {
        const raw = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        return parseFrame(raw);
      }
      let timer;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no frame within ${FRAME_TIMEOUT_MS} ms`)), FRAME_TIMEOUT_MS);
      });
      const { value, done } = await Promise.race([reader.read(), timeout]).finally(() => clearTimeout(timer));
      if (done) return null;
      buffer += decoder.decode(value, { stream: true });
    }
  }

  async function rest() {
    const frames = [];
    for (let frame = await next(); frame; frame = await next()) frames.push(frame);
    return frames;
  }

  return { res, next, rest };
}

async function waitUntil(check, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('waitUntil: timed out');
    await sleep(10);
  }
}

function countRunReads() {
  const realFindById = Run.findById.bind(Run);
  const counter = { calls: 0 };
  vi.spyOn(Run, 'findById').mockImplementation((...args) => {
    counter.calls += 1;
    return realFindById(...args);
  });
  return counter;
}

const asJson = (value) => JSON.parse(JSON.stringify(value));

describe('GET /api/runs/:runId/events: before the stream opens', () => {
  it.each(['abc', String(new mongoose.Types.ObjectId())])('%s: a JSON 404, no event stream', async (runId) => {
    const { base } = await startApp();
    const res = await fetch(`${base}/api/runs/${runId}/events`);
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    expect(await res.json()).toEqual({ error: { code: 'NOT_FOUND', message: 'run not found' } });
  });

  it('(a) a client gone during the first read: nothing is polled afterwards and nothing is kept open', async () => {
    const { base, streams } = await startApp({ pollMs: 10 });
    const runId = await idleRun();
    const realFindById = Run.findById.bind(Run);
    let calls = 0;
    vi.spyOn(Run, 'findById').mockImplementation((...args) => {
      calls += 1;
      const query = realFindById(...args);
      return { select: (fields) => ({ lean: async () => (await sleep(200), query.select(fields).lean()) }) };
    });
    const aborter = new AbortController();
    const request = fetch(`${base}/api/runs/${runId}/events`, { signal: aborter.signal }).catch((err) => err);
    await sleep(50);
    aborter.abort();
    await request;

    await sleep(400);
    expect(calls).toBe(1);
    expect(streams.size).toBe(0);
  });
});

describe('GET /api/runs/:runId/events: the stream', () => {
  it('a finished run gets the SSE headers, snapshot and end, then the stream closes', async () => {
    const { base, streams } = await startApp();
    const runId = await idleRun();
    await Run.updateOne({ _id: runId }, { $set: { status: 'success', finishedAt: new Date() } });

    const stream = await openEvents(`${base}/api/runs/${runId}/events`);
    expect(stream.res.status).toBe(200);
    expect(stream.res.headers.get('content-type')).toBe('text/event-stream');
    expect(stream.res.headers.get('cache-control')).toBe('no-cache');

    const frames = await stream.rest();
    expect(frames.map((f) => f.event)).toEqual(['snapshot', 'end']);
    expect(frames[0].data.run).toMatchObject({ id: runId, status: 'success' });
    expect(frames[0].data.nodes.map((n) => n.nodeId)).toEqual(['start', 'a', 'b']);
    expect(frames[1].data).toEqual({ status: 'success' });
    expect(streams.size).toBe(0);
  });

  it('a live run through a worker: snapshot, node events that add up to the stored logs, then run and end', async () => {
    const { base, streams } = await startApp({ pollMs: 20 });
    const runId = await idleRun();
    const stream = await openEvents(`${base}/api/runs/${runId}/events`);
    const snapshot = await stream.next();
    expect(snapshot.event).toBe('snapshot');
    expect(snapshot.data.run.status).toBe('running');

    await addNodeJob(worker.queue, runId, chain.nodes[0]);
    const frames = await stream.rest();

    expect(frames.slice(-2).map((f) => f.event)).toEqual(['run', 'end']);
    expect(frames.at(-2).data.changes.status).toBe('success');
    expect(frames.at(-1).data).toEqual({ status: 'success' });
    expect(frames.slice(0, -2).every((f) => f.event === 'node')).toBe(true);

    const stored = await NodeRun.find({ runId }).lean();
    for (const nodeRun of stored) {
      const fromSnapshot = snapshot.data.nodes.find((n) => n.nodeId === nodeRun.nodeId).logs;
      const fromEvents = frames.filter((f) => f.data?.nodeId === nodeRun.nodeId).flatMap((f) => f.data.logs);
      expect([...fromSnapshot, ...fromEvents]).toEqual(asJson(nodeRun.logs));
      expect(nodeRun.state).toBe('success');
    }
    const run = await Run.findById(runId).lean();
    expect([...snapshot.data.run.logs, ...frames.at(-2).data.logs]).toEqual(asJson(run.logs));
    expect(streams.size).toBe(0);
  });

  it('every data line is one line of JSON, even when the text contains \\n and \\r', async () => {
    const { base } = await startApp();
    const runId = await idleRun();
    const tricky = 'line one\nline two\rline three';
    await Run.updateOne(
      { _id: runId },
      pushLog(
        { $set: { status: 'failed', finishedAt: new Date(), error: { name: 'Error', message: tricky } } },
        logEntry('error', `run failed: Error: ${tricky}`),
      ),
    );

    const frames = await (await openEvents(`${base}/api/runs/${runId}/events`)).rest();

    for (const frame of frames) {
      expect(frame.raw.split('\n')).toHaveLength(2);
      expect(frame.raw.split('\n').filter((line) => line.startsWith('data: '))).toHaveLength(1);
    }
    expect(frames[0].data.run.error.message).toBe(tricky);
    expect(frames[0].data.run.logs.at(-1).message).toBe(`run failed: Error: ${tricky}`);
  });

  it('a client disconnect stops the polling', async () => {
    const { base, streams } = await startApp({ pollMs: 20 });
    const runId = await idleRun();
    const reads = countRunReads();
    const aborter = new AbortController();
    const stream = await openEvents(`${base}/api/runs/${runId}/events`, { signal: aborter.signal });
    await stream.next();
    await waitUntil(() => reads.calls >= 3);
    expect(streams.size).toBe(1);

    aborter.abort();
    await waitUntil(() => streams.size === 0);
    await sleep(50);
    const afterStop = reads.calls;
    await sleep(150);
    expect(reads.calls).toBe(afterStop);
  });

  it('sends a ": ping" heartbeat while the run is quiet', async () => {
    const { base } = await startApp({ pollMs: 60_000, heartbeatMs: 30 });
    const runId = await idleRun();
    const stream = await openEvents(`${base}/api/runs/${runId}/events`);
    expect((await stream.next()).event).toBe('snapshot');

    const ping = await stream.next();
    expect(ping.event).toBeNull();
    expect(ping.comments).toEqual(['ping']);
  });

  it('a failing poll logs one line with credentials hidden, then ends the stream without an end event', async () => {
    const { base, streams } = await startApp({ pollMs: 20 });
    const runId = await idleRun();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const stream = await openEvents(`${base}/api/runs/${runId}/events`);
    expect((await stream.next()).event).toBe('snapshot');

    vi.spyOn(Run, 'findById').mockReturnValue({
      select: () => ({ lean: () => Promise.reject(new Error('connect to mongodb://user:secret@db failed')) }),
    });
    const frames = await stream.rest();

    expect(frames.map((f) => f.event)).not.toContain('end');
    expect(log.mock.calls).toEqual([
      [`run ${runId}: stream stopped, poll failed: Error: connect to mongodb://***@db failed`],
    ]);
    expect(streams.size).toBe(0);
  });

  it('polls never overlap: the next poll starts only after the previous one ends', async () => {
    const { base } = await startApp({ pollMs: 5 });
    const runId = await idleRun();
    const stream = await openEvents(`${base}/api/runs/${runId}/events`);
    await stream.next();

    const realFindById = Run.findById.bind(Run);
    let active = 0;
    let most = 0;
    let polls = 0;
    vi.spyOn(Run, 'findById').mockImplementation((...args) => {
      const query = realFindById(...args);
      return {
        select: (fields) => ({
          lean: async () => {
            polls += 1;
            active += 1;
            most = Math.max(most, active);
            await sleep(60);
            active -= 1;
            return query.select(fields).lean();
          },
        }),
      };
    });

    await waitUntil(() => polls >= 4);
    expect(most).toBe(1);
  });
});

describe('server/sse.js', () => {
  class FakeResponse extends EventEmitter {
    constructor({ destroyed = false } = {}) {
      super();
      this.destroyed = destroyed;
      this.writes = [];
      this.headers = null;
      this.ends = 0;
    }
    writeHead(status, headers) {
      this.headers = { status, ...headers };
    }
    flushHeaders() {}
    write(text) {
      this.writes.push(text);
    }
    end() {
      this.ends += 1;
      this.emit('close');
    }
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('writes the headers, one frame per send, and a ping per heartbeat', () => {
    vi.useFakeTimers();
    const res = new FakeResponse();
    const stream = openStream(res, { heartbeatMs: 50 });

    expect(res.headers).toEqual({ status: 200, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    stream.send('node', { nodeId: 'a', note: 'x\ny' });
    vi.advanceTimersByTime(120);

    expect(res.writes).toEqual(['event: node\ndata: {"nodeId":"a","note":"x\\ny"}\n\n', ': ping\n\n', ': ping\n\n']);
    stream.close();
  });

  it('(b) after close, send and the heartbeat write nothing, and a second close ends nothing', () => {
    vi.useFakeTimers();
    const res = new FakeResponse();
    const stream = openStream(res, { heartbeatMs: 50 });
    const closed = vi.fn();
    stream.onClose(closed);

    stream.close();
    stream.close();
    stream.send('node', { nodeId: 'a' });
    vi.advanceTimersByTime(500);

    expect(res.ends).toBe(1);
    expect(res.writes).toEqual([]);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(stream.isClosed()).toBe(true);
  });

  it('(a) a response already destroyed: nothing is written, and onClose runs at once', () => {
    const res = new FakeResponse({ destroyed: true });
    const stream = openStream(res, { heartbeatMs: 50 });
    const closed = vi.fn();

    stream.onClose(closed);
    stream.send('snapshot', {});

    expect(stream.isClosed()).toBe(true);
    expect(closed).toHaveBeenCalledTimes(1);
    expect(res.headers).toBeNull();
    expect(res.writes).toEqual([]);
  });

  it('a client disconnect (the response closes) marks the stream closed and stops the heartbeat', () => {
    vi.useFakeTimers();
    const res = new FakeResponse();
    const stream = openStream(res, { heartbeatMs: 50 });

    res.emit('close');
    vi.advanceTimersByTime(200);

    expect(stream.isClosed()).toBe(true);
    expect(res.writes).toEqual([]);
  });

  it('createStreamSet: closeAll waits for a stop in progress, and an add after closeAll is stopped at once', async () => {
    const set = createStreamSet();
    let finishStop;
    const slow = { stop: vi.fn(() => new Promise((resolve) => (finishStop = resolve))) };
    expect(set.add(slow)).toBe(true);
    expect(set.size).toBe(1);

    let done = false;
    const closing = set.closeAll().then(() => (done = true));
    await sleep(20);
    expect(set.closing).toBe(true);
    expect(done).toBe(false);
    finishStop();
    await closing;
    expect(done).toBe(true);

    const late = { stop: vi.fn(async () => {}) };
    expect(set.add(late)).toBe(false);
    expect(late.stop).toHaveBeenCalledTimes(1);
  });

  it('createStreamSet: closeAll never rejects, even when a stop fails', async () => {
    const set = createStreamSet();
    set.add({ stop: () => Promise.reject(new Error('broken')) });
    await expect(set.closeAll()).resolves.toBeUndefined();
  });
});
