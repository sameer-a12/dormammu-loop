import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import request from 'supertest';
import http from 'node:http';
import mongoose from 'mongoose';
import { createApp } from '../server/app.js';
import { Run } from '../server/models/run.js';
import { NodeRun } from '../server/models/nodeRun.js';
import { secretMatches } from '../server/services/webhookService.js';
import { QUEUE_NAME, TRIGGER_QUEUE_NAME, DLQ_NAME } from '../server/queue.js';
import { useMemoryMongo } from './helpers/memoryMongo.js';
import { useRedis } from './helpers/redis.js';
import { useTestWorker, waitForRun } from './helpers/runs.js';
import { testServices, loadFixture } from './helpers/fixtures.js';

useMemoryMongo();
const redis = useRedis();
const services = testServices();
const worker = useTestWorker(redis, { services });

const SECRET = 'fixture-6-test-secret-0001';
const BODY_MESSAGE = 'request body must be a JSON object (Content-Type: application/json)';
const NOT_FOUND = { error: { code: 'NOT_FOUND', message: 'webhook not found' } };
const UNAUTHORIZED = { error: { code: 'UNAUTHORIZED', message: 'missing or invalid webhook secret' } };

let app = null;
let hookId = null;
let manualId = null;
let cronId = null;

async function saveWorkflow(workflow) {
  const res = await request(app).post('/api/workflows').send(workflow);
  expect(res.status).toBe(201);
  return res.body.id;
}

beforeAll(() => {
  if (worker.queue) app = createApp({ queue: worker.queue, triggerQueue: worker.triggerQueue });
});

beforeEach(async () => {
  if (!app) return;
  hookId = await saveWorkflow(loadFixture('workflow-6-webhook.json'));
  manualId = await saveWorkflow({
    name: 'Manual only',
    nodes: [
      { id: 'start', type: 'manual' },
      { id: 'mark', type: 'transform', config: { set: { ok: true } } },
    ],
    edges: [{ source: 'start', target: 'mark' }],
  });
  cronId = await saveWorkflow({
    name: 'Cron only',
    nodes: [
      { id: 'tick', type: 'cron', config: { pattern: '*/5 * * * *' } },
      { id: 'mark', type: 'transform', config: { set: { ok: true } } },
    ],
    edges: [{ source: 'tick', target: 'mark' }],
  });
});

const hook = (id = hookId) => request(app).post(`/api/webhooks/${id}`);
const sendJson = (req, body) => req.set('Content-Type', 'application/json').send(body);
const emailsFor = (runId) => services.email.sends.filter((send) => send.idempotencyKey.startsWith(`${runId}:`));

async function expectNoNewRun(action) {
  const before = await Run.countDocuments();
  const res = await action();
  expect(await Run.countDocuments()).toBe(before);
  return res;
}

function rawPost(path, headers) {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const req = http.request(
        { host: '127.0.0.1', port: server.address().port, path, method: 'POST', headers },
        (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            text += chunk;
          });
          res.on('end', () => {
            server.close();
            resolve({ status: res.statusCode, body: JSON.parse(text) });
          });
        },
      );
      req.on('error', (err) => {
        server.close();
        reject(err);
      });
      req.end();
    });
  });
}

describe('secretMatches', () => {
  it('is true only for the exact same string', () => {
    expect(secretMatches(SECRET, SECRET)).toBe(true);
    expect(secretMatches('fixture-6-test-secret-0002', SECRET)).toBe(false);
    expect(secretMatches(SECRET.toUpperCase(), SECRET)).toBe(false);
  });

  it('is false for a different length, without throwing', () => {
    expect(secretMatches('short', SECRET)).toBe(false);
    expect(secretMatches(`${SECRET}-and-more`, SECRET)).toBe(false);
    expect(secretMatches('', SECRET)).toBe(false);
  });

  it.each([undefined, null, 42, ['fixture-6-test-secret-0001'], { s: SECRET }])(
    'is false when the sent value is not a string (%j)',
    (sent) => {
      expect(secretMatches(sent, SECRET)).toBe(false);
    },
  );

  it('is false when the stored value is not a string', () => {
    expect(secretMatches(SECRET, undefined)).toBe(false);
  });
});

describe('webhook route: 404 for anything that is not a webhook workflow', () => {
  it.each([
    ['an invalid id', () => 'not-an-id'],
    ['an unknown id', () => String(new mongoose.Types.ObjectId())],
    ['a manual workflow', () => manualId],
    ['a cron workflow', () => cronId],
  ])('%s gives the same 404 and creates no run', async (_label, id) => {
    const res = await expectNoNewRun(() => sendJson(hook(id()).set('X-Webhook-Secret', SECRET), { priority: 'high' }));
    expect(res.status).toBe(404);
    expect(res.body).toEqual(NOT_FOUND);
  });

  it('only POST is a webhook route', async () => {
    const res = await request(app).get(`/api/webhooks/${hookId}`);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('ROUTE_NOT_FOUND');
  });
});

describe('webhook route: 401 for a missing or wrong secret', () => {
  it.each([
    ['no header', null],
    ['a wrong secret', 'fixture-6-test-secret-9999'],
    ['the secret in another case', SECRET.toUpperCase()],
    ['an empty header', ''],
  ])('%s gives 401, creates no run and never shows a secret', async (_label, sent) => {
    let req = hook();
    if (sent !== null) req = req.set('X-Webhook-Secret', sent);
    const res = await expectNoNewRun(() => sendJson(req, { title: 'x', priority: 'high' }));
    expect(res.status).toBe(401);
    expect(res.body).toEqual(UNAUTHORIZED);
    const text = JSON.stringify(res.body) + JSON.stringify(res.headers);
    expect(text).not.toContain(SECRET);
    if (sent) expect(text).not.toContain(sent);
  });

  it('a wrong secret with malformed JSON is still 401: the secret is checked before the body', async () => {
    const res = await sendJson(hook().set('X-Webhook-Secret', 'wrong-secret-0000000'), '{"title": ');
    expect(res.status).toBe(401);
    expect(res.body).toEqual(UNAUTHORIZED);
  });

  it('a wrong secret with a body of about 1 MB gives a clean 401, ten times in a row', async () => {
    const big = JSON.stringify({ blob: 'x'.repeat(1024 * 1024) });
    for (let i = 0; i < 10; i += 1) {
      const res = await sendJson(hook().set('X-Webhook-Secret', 'wrong-secret-0000000'), big);
      expect(res.status).toBe(401);
      expect(res.body).toEqual(UNAUTHORIZED);
    }
  });
});

describe('webhook route: 400 and 413 for a body that is not one JSON object', () => {
  const authorized = () => hook().set('X-Webhook-Secret', SECRET);

  it('no body at all', async () => {
    const res = await expectNoNewRun(() => authorized());
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: { code: 'BAD_REQUEST', message: BODY_MESSAGE } });
  });

  it('an empty application/json body with Content-Length 0 (the parser would turn it into {})', async () => {
    const res = await expectNoNewRun(() => sendJson(authorized(), ''));
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: { code: 'BAD_REQUEST', message: BODY_MESSAGE } });
  });

  it('an empty chunked application/json body (no Content-Length)', async () => {
    const res = await expectNoNewRun(() =>
      rawPost(`/api/webhooks/${hookId}`, {
        'Content-Type': 'application/json',
        'Transfer-Encoding': 'chunked',
        'X-Webhook-Secret': SECRET,
      }),
    );
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: { code: 'BAD_REQUEST', message: BODY_MESSAGE } });
  });

  it('JSON text sent as text/plain is not parsed', async () => {
    const res = await expectNoNewRun(() =>
      authorized().set('Content-Type', 'text/plain').send('{"title":"x","priority":"high"}'),
    );
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe(BODY_MESSAGE);
  });

  it('a JSON array', async () => {
    const res = await expectNoNewRun(() => sendJson(authorized(), [{ priority: 'high' }]));
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe(BODY_MESSAGE);
  });

  it('malformed JSON with the right secret is 400 INVALID_JSON', async () => {
    const res = await expectNoNewRun(() => sendJson(authorized(), '{"title": '));
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: { code: 'INVALID_JSON', message: 'request body is not valid JSON' } });
  });

  it('a key starting with "$" fails the run input check', async () => {
    const res = await expectNoNewRun(() => sendJson(authorized(), { title: 'x', $where: '1' }));
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('invalid run input');
    expect(res.body.error.details).toEqual(['input: key "$where" must not start with "$"']);
  });

  it('a body over 2 MB is 413', async () => {
    const res = await expectNoNewRun(() =>
      sendJson(authorized(), JSON.stringify({ blob: 'x'.repeat(2 * 1024 * 1024) })),
    );
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });
});

describe('webhook route: 202 starts a run with the body as its input (fixture 6, live worker)', () => {
  async function fire(body) {
    const res = await sendJson(hook().set('X-Webhook-Secret', SECRET), body);
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ runId: expect.any(String), status: 'running' });
    expect(res.headers.location).toBe(`/api/runs/${res.body.runId}`);
    return res.body.runId;
  }

  async function nodeRuns(runId) {
    const runs = await NodeRun.find({ runId }).lean();
    return Object.fromEntries(runs.map((run) => [run.nodeId, run]));
  }

  it('high priority: the run input is exactly the body, the run succeeds and one email is sent', async () => {
    const body = { title: 'Disk full on db-1', priority: 'high', host: 'db-1', tags: ['disk', 'prod'] };
    const runId = await fire(body);
    const run = await waitForRun(runId);

    expect(run.status).toBe('success');
    expect(run.trigger).toBe('webhook');
    expect(Object.hasOwn(run, 'triggerKey')).toBe(false);
    expect(run.input).toEqual(body);
    expect(JSON.stringify(run.input)).not.toContain(SECRET);
    const nodes = await nodeRuns(runId);
    expect(nodes.hook.output).toEqual(body);
    expect(nodes.isHigh.branch).toBe('true');
    const sends = emailsFor(runId);
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ to: 'ops@example.com', subject: 'High priority event' });
    expect(JSON.parse(sends[0].text)).toEqual({ title: 'Disk full on db-1', priority: 'high' });
  });

  it('low priority: "alert" is skipped, no email, the run succeeds', async () => {
    const runId = await fire({ title: 'Nightly backup done', priority: 'low' });
    const run = await waitForRun(runId);

    expect(run.status).toBe('success');
    const nodes = await nodeRuns(runId);
    expect(nodes.isHigh.branch).toBe('false');
    expect(nodes.alert.state).toBe('skipped');
    expect(emailsFor(runId)).toEqual([]);
  });

  it('no priority: "normalize" fails on attempt 1 (PermanentNodeError, no retries) with one DLQ entry', async () => {
    const runId = await fire({ title: 'No priority given' });
    const run = await waitForRun(runId);

    expect(run.status).toBe('failed');
    const nodes = await nodeRuns(runId);
    expect(nodes.normalize).toMatchObject({
      state: 'failed',
      attempts: 1,
      error: { name: 'PermanentNodeError', message: 'Transform: missing path(s) in input: priority' },
    });
    expect(nodes.isHigh.state).toBe('skipped');
    expect(nodes.alert.state).toBe('skipped');
    expect(emailsFor(runId)).toEqual([]);
    const entry = await worker.deadLetters.getJob(`${runId}-normalize`);
    expect(entry?.data).toMatchObject({ runId, nodeId: 'normalize', nodeType: 'transform' });
  });

  it('an explicit {} is accepted (unlike an empty body); the run then fails at "normalize"', async () => {
    const runId = await fire({});
    const run = await waitForRun(runId);

    expect(run.input).toEqual({});
    expect(run.status).toBe('failed');
    const nodes = await nodeRuns(runId);
    expect(nodes.normalize.error.message).toBe('Transform: missing path(s) in input: title, priority');
  });

  it('"run now" (POST /api/workflows/:id/runs) still works for a webhook workflow, without a secret', async () => {
    const res = await request(app)
      .post(`/api/workflows/${hookId}/runs`)
      .send({ input: { title: 'Manual test', priority: 'low' } });
    expect(res.status).toBe(202);
    const run = await waitForRun(res.body.runId);
    expect(run.status).toBe('success');
    expect(run.trigger).toBe('manual');
  });

  it('the logs of a webhook run never contain the secret (unique test queues, never the real ones)', async () => {
    const realNames = [QUEUE_NAME, TRIGGER_QUEUE_NAME, DLQ_NAME];
    for (const name of [worker.queue.name, worker.deadLetters.name, worker.triggerQueue.name]) {
      expect(realNames).not.toContain(name);
      expect(name).toMatch(/^test-/);
    }

    const body = { title: 'Disk full on db-1', priority: 'high' };
    const highId = await fire(body);
    const failedId = await fire({ title: 'No priority given' });
    await waitForRun(highId);
    await waitForRun(failedId);

    for (const runId of [highId, failedId]) {
      const run = await Run.findById(runId).lean();
      const nodes = await NodeRun.find({ runId }).lean();
      const allLogs = [run.logs, ...nodes.map((node) => node.logs)];
      expect(run.logs[0].message).toBe('run started (trigger: webhook)');
      expect(nodes.every((node) => node.logs.length > 0)).toBe(true);
      expect(JSON.stringify(allLogs)).not.toContain(SECRET);
    }
    const hookNode = await NodeRun.findOne({ runId: highId, nodeId: 'hook' }).lean();
    expect(hookNode.logs.at(-1)).toMatchObject({ message: 'success', preview: JSON.stringify(body) });
  });
});
