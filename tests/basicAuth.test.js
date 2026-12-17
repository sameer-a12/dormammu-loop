import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { createApp } from '../server/app.js';
import { createQueue } from '../server/queue.js';
import { createWorkflow } from '../server/services/workflowService.js';
import { BASIC_AUTH_REALM } from '../server/middleware/basicAuth.js';
import { useMemoryMongo } from './helpers/memoryMongo.js';
import { useRedis, REDIS_TEST, uniqueQueueName, removeQueue } from './helpers/redis.js';
import { loadFixture } from './helpers/fixtures.js';

useMemoryMongo();
useRedis();

const LOGIN = { user: 'admin', pass: 'correct-horse-battery' };
const WEBHOOK_SECRET = 'fixture-6-test-secret-0001';

let queue = null;
let triggerQueue = null;

beforeAll(() => {
  queue = createQueue({ ...REDIS_TEST, name: uniqueQueueName('test-basic-auth'), failFast: true });
  triggerQueue = createQueue({ ...REDIS_TEST, name: uniqueQueueName('test-basic-auth-triggers'), failFast: true });
});

afterAll(async () => {
  if (queue) await removeQueue(queue);
  if (triggerQueue) await removeQueue(triggerQueue);
});

const basic = (user, pass) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

function expectLoginRequired(res) {
  expect(res.status).toBe(401);
  expect(res.headers['www-authenticate']).toBe(BASIC_AUTH_REALM);
  expect(res.body).toEqual({ error: { code: 'UNAUTHORIZED', message: 'login required' } });
  expect(JSON.stringify(res.headers) + res.text).not.toContain(LOGIN.pass);
}

describe('Basic Auth', () => {
  it('without a login configured, the API is open', async () => {
    const app = createApp({ queue, triggerQueue });
    const res = await request(app).get('/api/workflows');
    expect(res.status).toBe(200);
    expect(res.headers['www-authenticate']).toBeUndefined();
  });

  it('a missing login, a wrong password or a wrong user gives 401 with the login header', async () => {
    const app = createApp({ queue, triggerQueue, basicAuth: LOGIN });
    expectLoginRequired(await request(app).get('/api/workflows'));
    expectLoginRequired(await request(app).get('/api/workflows').set('Authorization', basic(LOGIN.user, 'wrong')));
    expectLoginRequired(await request(app).get('/api/workflows').set('Authorization', basic('someone', LOGIN.pass)));
  });

  it('the right login gives 200', async () => {
    const app = createApp({ queue, triggerQueue, basicAuth: LOGIN });
    const res = await request(app).get('/api/workflows').set('Authorization', basic(LOGIN.user, LOGIN.pass));
    expect(res.status).toBe(200);
  });

  it('a webhook works without a login', async () => {
    const app = createApp({ queue, triggerQueue, basicAuth: LOGIN });
    const workflow = await createWorkflow(loadFixture('workflow-6-webhook.json'));
    const res = await request(app)
      .post(`/api/webhooks/${workflow._id}`)
      .set('X-Webhook-Secret', WEBHOOK_SECRET)
      .send({ title: 'Disk full', priority: 'high' });
    expect(res.status).toBe(202);
    expect(res.body.runId).toEqual(expect.any(String));
  });
});
