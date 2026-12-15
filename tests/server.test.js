import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { startServer } from '../server/server.js';
import { DbConnectError } from '../server/db.js';
import { RedisConnectError, createQueue, schedulerIdFor, TICK_JOB_NAME } from '../server/queue.js';
import { ScheduleSyncError } from '../server/services/scheduleService.js';
import { Workflow } from '../server/models/workflow.js';
import { Run } from '../server/models/run.js';
import { NodeRun } from '../server/models/nodeRun.js';
import { useRedis, REDIS_TEST, uniqueQueueName, removeQueue } from './helpers/redis.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const PROCESS_TEST_TIMEOUT_MS = 20_000;
const UNUSED_PORT = 6390;
const redisSettings = { redisHost: REDIS_TEST.host, redisPort: REDIS_TEST.port };
let mongo;
let queueNames = [];

useRedis();

function testQueues() {
  const names = { queueName: uniqueQueueName('test-server'), triggerQueueName: uniqueQueueName('test-server-triggers') };
  queueNames.push(names.queueName, names.triggerQueueName);
  return names;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const name of queueNames) await removeQueue(createQueue({ ...REDIS_TEST, name }));
  queueNames = [];
});

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

function runIndex(extraEnv) {
  const env = { ...process.env };
  delete env.MONGODB_URI;
  delete env.PORT;
  return spawnSync(process.execPath, ['server/index.js'], {
    cwd: root,
    env: { ...env, ...extraEnv },
    encoding: 'utf8',
    timeout: 20_000,
  });
}

describe('startServer', () => {
  it('connects, serves real HTTP requests, and stop() closes everything', async () => {
    const names = testQueues();
    const { server, port, queue, triggerQueue, stop } = await startServer({
      port: 0,
      mongodbUri: mongo.getUri('server-test'),
      ...redisSettings,
      ...names,
    });
    expect(queue.name).toBe(names.queueName);
    expect(triggerQueue.name).toBe(names.triggerQueueName);
    expect(queue.opts.connection.enableOfflineQueue).toBe(false);
    expect(triggerQueue.opts.connection.enableOfflineQueue).toBe(false);
    expect(port).toBeGreaterThan(0);
    expect(mongoose.connection.readyState).toBe(1);

    const res = await fetch(`http://127.0.0.1:${port}/api/workflows`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);

    const first = stop();
    expect(stop()).toBe(first);
    await first;

    expect(server.listening).toBe(false);
    expect(queue.closed).toBe(true);
    expect(triggerQueue.closed).toBe(true);
    expect(mongoose.connection.readyState).toBe(0);
    await expect(fetch(`http://127.0.0.1:${port}/api/workflows`)).rejects.toThrow();
  });

  it('stop() with an open event stream ends the stream and finishes quickly, not after the 10 s force close', async () => {
    const names = testQueues();
    const uri = mongo.getUri('server-stream-test');
    await mongoose.connect(uri);
    const run = await Run.create({
      workflowId: new mongoose.Types.ObjectId(),
      snapshot: { nodes: [{ id: 'start', type: 'manual' }], edges: [] },
      startedAt: new Date(),
    });
    await NodeRun.create({ runId: run._id, nodeId: 'start', state: 'pending' });
    await mongoose.disconnect();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { port, stop } = await startServer({ port: 0, mongodbUri: uri, ...redisSettings, ...names });
    const res = await fetch(`http://127.0.0.1:${port}/api/runs/${run._id}/events`);
    const reader = res.body.getReader();
    let text = '';
    while (!text.includes('\n\n')) text += new TextDecoder().decode((await reader.read()).value);
    expect(text.startsWith('event: snapshot\n')).toBe(true);

    const started = Date.now();
    await stop();
    expect(Date.now() - started).toBeLessThan(3000);

    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      text += new TextDecoder().decode(chunk.value);
    }
    expect(text).not.toContain('event: end');
    expect(mongoose.connection.readyState).toBe(0);
    expect(log).not.toHaveBeenCalled();
  });

  it('syncs the schedules at start: a cron workflow gets its scheduler, an orphan scheduler is removed', async () => {
    const names = testQueues();
    const uri = mongo.getUri('server-sync-test');
    await mongoose.connect(uri);
    const cronWorkflow = await Workflow.create({
      name: 'Saved without the API',
      nodes: [{ id: 'tick', type: 'cron', config: { pattern: '*/5 * * * *' } }],
      edges: [],
    });
    await mongoose.disconnect();
    const seed = createQueue({ ...REDIS_TEST, name: names.triggerQueueName });
    const orphanId = schedulerIdFor(String(new mongoose.Types.ObjectId()));
    await seed.upsertJobScheduler(orphanId, { pattern: '* * * * *' }, { name: TICK_JOB_NAME });
    await seed.close();

    const { triggerQueue, stop } = await startServer({ port: 0, mongodbUri: uri, ...redisSettings, ...names });
    try {
      const keys = (await triggerQueue.getJobSchedulers()).map((s) => s.key);
      expect(keys).toEqual([schedulerIdFor(String(cronWorkflow._id))]);
    } finally {
      await stop();
    }
  });

  it('a cron workflow with an invalid pattern written past the API stops the start with ScheduleSyncError, and undoes it', async () => {
    const names = testQueues();
    const uri = mongo.getUri('server-sync-fail-test');
    await mongoose.connect(uri);
    await Workflow.collection.insertOne({
      name: 'Broken cron',
      nodes: [{ id: 'tick', type: 'cron', config: { pattern: 'not a pattern' } }],
      edges: [],
    });
    await mongoose.disconnect();

    const err = await startServer({ port: 0, mongodbUri: uri, ...redisSettings, ...names }).catch((e) => e);

    expect(err).toBeInstanceOf(ScheduleSyncError);
    expect(err.message).toMatch(/^could not sync cron schedules: /);
    expect(mongoose.connection.readyState).toBe(0);
  });

  it('a wrong URI fails with DbConnectError and never shows the password', async () => {
    const err = await startServer({
      port: 0,
      mongodbUri: 'mongodb://alice:s3cret@127.0.0.1:1/x',
      serverSelectionTimeoutMS: 500,
      ...redisSettings,
      ...testQueues(),
    }).catch((e) => e);

    expect(err).toBeInstanceOf(DbConnectError);
    expect(err.message).not.toContain('s3cret');
    expect(mongoose.connection.readyState).toBe(0);
  });

  it('a port already in use fails with EADDRINUSE and disconnects MongoDB again', async () => {
    const blocker = http.createServer();
    await new Promise((resolve) => blocker.listen(0, resolve));
    const busyPort = blocker.address().port;

    try {
      const err = await startServer({
        port: busyPort,
        mongodbUri: mongo.getUri('server-test'),
        ...redisSettings,
        ...testQueues(),
      }).catch((e) => e);
      expect(err.code).toBe('EADDRINUSE');
      expect(mongoose.connection.readyState).toBe(0);
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });

  it('Redis not reachable: RedisConnectError with the Memurai hint, quickly, and MongoDB is disconnected again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const started = Date.now();

    const err = await startServer({
      port: 0,
      mongodbUri: mongo.getUri('server-test'),
      redisHost: REDIS_TEST.host,
      redisPort: UNUSED_PORT,
      redisTimeoutMS: 500,
      queueName: uniqueQueueName('test-server-down'),
      triggerQueueName: uniqueQueueName('test-server-down-triggers'),
    }).catch((e) => e);

    expect(err).toBeInstanceOf(RedisConnectError);
    expect(err.message).toMatch(
      new RegExp(`^could not connect to Redis at 127\\.0\\.0\\.1:${UNUSED_PORT} \\(.+\\)\\. Is Memurai running\\? net start memurai$`),
    );
    expect(Date.now() - started).toBeLessThan(2000);
    expect(mongoose.connection.readyState).toBe(0);
  });
});

describe('server/index.js as a real process', () => {
  it('exits with code 1 and a clear message when MONGODB_URI is missing', () => {
    const result = runIndex({});
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('MONGODB_URI is required');
  }, PROCESS_TEST_TIMEOUT_MS);

  it('exits with code 1 on a bad PORT and never prints the URI or its password', () => {
    const result = runIndex({ PORT: 'abc', MONGODB_URI: 'mongodb+srv://alice:s3cretPass@cluster0.example.mongodb.net/x' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('PORT must be a whole number from 1 to 65535');
    expect(result.stderr + result.stdout).not.toContain('s3cretPass');
    expect(result.stderr + result.stdout).not.toContain('cluster0');
  }, PROCESS_TEST_TIMEOUT_MS);
});
