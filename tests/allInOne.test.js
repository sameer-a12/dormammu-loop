import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { startAllInOne } from '../server/allInOne.js';
import { ConfigError } from '../server/config.js';
import { createQueue, deadLetterQueueName } from '../server/queue.js';
import { useRedis, REDIS_TEST, uniqueQueueName, removeQueue } from './helpers/redis.js';
import { waitForRun } from './helpers/runs.js';

const TEST_TIMEOUT_MS = 20_000;
const LOGIN = { user: 'admin', pass: 'correct-horse-battery' };
const AUTH = `Basic ${Buffer.from(`${LOGIN.user}:${LOGIN.pass}`).toString('base64')}`;

const twoStep = {
  name: 'All in one',
  nodes: [
    { id: 'start', type: 'manual' },
    { id: 'step', type: 'transform', config: { set: { done: true } } },
  ],
  edges: [{ source: 'start', target: 'step' }],
};

let mongo = null;
let clientDir = null;

useRedis();

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  clientDir = await mkdtemp(join(tmpdir(), 'dormammu-client-'));
  await writeFile(join(clientDir, 'index.html'), '<!doctype html><title>client build</title>');
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
  if (clientDir) await rm(clientDir, { recursive: true, force: true });
});

function optionsFor(queueName) {
  return {
    port: 0,
    mongodbUri: mongo.getUri('all-in-one-test'),
    redisHost: REDIS_TEST.host,
    redisPort: REDIS_TEST.port,
    workerConcurrency: 2,
    queueName,
    triggerQueueName: `${queueName}-triggers`,
    clientDir,
    basicAuth: LOGIN,
  };
}

async function removeAllQueues(queueName) {
  for (const name of [queueName, deadLetterQueueName(queueName), `${queueName}-triggers`]) {
    await removeQueue(createQueue({ ...REDIS_TEST, name }));
  }
}

async function api(port, method, path, body) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { Authorization: AUTH, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

describe('startAllInOne', () => {
  it('refuses to start without a login, before connecting to MongoDB', async () => {
    const queueName = uniqueQueueName('test-all-in-one');
    await expect(startAllInOne({ ...optionsFor(queueName), basicAuth: null })).rejects.toBeInstanceOf(ConfigError);
    expect(mongoose.connection.readyState).toBe(0);
  });

  it(
    'a run started through the API succeeds through the in-process worker, and stop() disconnects MongoDB once',
    async () => {
      const queueName = uniqueQueueName('test-all-in-one');
      const { port, stop } = await startAllInOne(optionsFor(queueName));
      let stopped = false;
      try {
        const saved = await api(port, 'POST', '/api/workflows', twoStep);
        expect(saved.status).toBe(201);
        const started = await api(port, 'POST', `/api/workflows/${saved.body.id}/runs`, { input: {} });
        expect(started.status).toBe(202);

        const run = await waitForRun(started.body.runId);
        expect(run.status).toBe('success');

        const disconnect = vi.spyOn(mongoose, 'disconnect');
        await stop();
        stopped = true;
        expect(disconnect).toHaveBeenCalledTimes(1);
        expect(mongoose.connection.readyState).toBe(0);
      } finally {
        if (!stopped) await stop().catch(() => {});
        await removeAllQueues(queueName);
      }
    },
    TEST_TIMEOUT_MS,
  );
});
