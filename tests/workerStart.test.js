import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createQueue, deadLetterQueueName, schedulerIdFor, RedisConnectError } from '../server/queue.js';
import { syncSchedule } from '../server/services/scheduleService.js';
import { Run } from '../server/models/run.js';
import { createWorkflow } from '../server/services/workflowService.js';
import { startRun } from '../server/services/runService.js';
import { startWorker } from '../worker/nodeWorker.js';
import { Record } from '../server/models/record.js';
import { NodeRun } from '../server/models/nodeRun.js';
import { startMockApi } from './mock/mockApi.js';
import { useRedis, REDIS_TEST, uniqueQueueName, removeQueue } from './helpers/redis.js';
import { waitForRun } from './helpers/runs.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const PROCESS_TEST_TIMEOUT_MS = 20_000;
const WORKER_TEST_MS = 10_000;
const UNUSED_PORT = 6390;
let mongo;

const idleQueue = { add: async () => ({}) };

const twoStep = {
  nodes: [
    { id: 'start', type: 'manual' },
    { id: 'step', type: 'transform', config: { set: { done: true } } },
  ],
  edges: [{ source: 'start', target: 'step' }],
};

const triggersFor = (queueName) => `${queueName}-triggers`;

async function waitForDoc(read, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const doc = await read();
    if (doc) return doc;
    if (Date.now() > deadline) throw new Error(`waitForDoc: nothing found within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function removeWorkerQueues(queueName) {
  for (const name of [queueName, deadLetterQueueName(queueName), triggersFor(queueName)]) {
    await removeQueue(createQueue({ ...REDIS_TEST, name }));
  }
}

function captureLogger() {
  const lines = [];
  const logger = {
    info: (message) => lines.push(`info: ${message}`),
    warn: (message) => lines.push(`warn: ${message}`),
    error: (message) => lines.push(`error: ${message}`),
  };
  return { lines, logger };
}

useRedis();

afterEach(() => {
  vi.restoreAllMocks();
});

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

describe('startWorker', () => {
  it('connects, runs a Worker on the given queue, and stop() closes everything', async () => {
    const queueName = uniqueQueueName('test-start-worker');
    const { worker, cronWorker, queue, deadLetters, recovery, stop } = await startWorker({
      mongodbUri: mongo.getUri('worker-test'),
      redisHost: REDIS_TEST.host,
      redisPort: REDIS_TEST.port,
      workerConcurrency: 3,
      queueName,
      triggerQueueName: triggersFor(queueName),
    });

    try {
      expect(queue.name).toBe(queueName);
      expect(worker.name).toBe(queueName);
      expect(worker.concurrency).toBe(3);
      expect(queue.opts.connection).not.toHaveProperty('enableOfflineQueue');
      expect(deadLetters.name).toBe(`${queueName}-dlq`);
      expect(deadLetters.opts.connection).not.toHaveProperty('enableOfflineQueue');
      expect(mongoose.connection.readyState).toBe(1);
      expect(cronWorker.name).toBe(triggersFor(queueName));
      await worker.waitUntilReady();
      await cronWorker.waitUntilReady();
      expect(worker.isRunning()).toBe(true);
      expect(cronWorker.isRunning()).toBe(true);
      expect(recovery.isStopped()).toBe(false);

      const first = stop();
      expect(stop()).toBe(first);
      expect(recovery.isStopped()).toBe(true);
      await first;

      expect(worker.closed).toBe(true);
      expect(cronWorker.closed).toBe(true);
      expect(queue.closed).toBe(true);
      expect(deadLetters.closed).toBe(true);
      expect(mongoose.connection.readyState).toBe(0);
    } finally {
      await stop();
      await removeWorkerQueues(queueName);
    }
  });

  it('a timed recovery pass adds a missing job, its line reaches the logger, and the worker finishes the run', async () => {
    const queueName = uniqueQueueName('test-worker-recovery');
    const { lines, logger } = captureLogger();
    const { stop } = await startWorker({
      mongodbUri: mongo.getUri('worker-recovery-test'),
      redisHost: REDIS_TEST.host,
      redisPort: REDIS_TEST.port,
      workerConcurrency: 1,
      queueName,
      triggerQueueName: triggersFor(queueName),
      recoveryIntervalMS: 200,
      services: { logger },
    });

    try {
      const saved = await createWorkflow({ name: 'recovery loop test', ...twoStep });
      const { run } = await startRun(String(saved._id), {}, { queue: idleQueue });

      const finished = await waitForRun(run._id);
      expect(finished.status).toBe('success');
      expect(lines).toContain('warn: recovery: node start: job added again (it was missing)');
    } finally {
      await stop();
      await removeWorkerQueues(queueName);
    }
  }, WORKER_TEST_MS);

  it('its cron Worker starts a run for a promoted tick, and the run succeeds', async () => {
    const queueName = uniqueQueueName('test-worker-cron');
    const { lines, logger } = captureLogger();
    const { stop } = await startWorker({
      mongodbUri: mongo.getUri('worker-cron-test'),
      redisHost: REDIS_TEST.host,
      redisPort: REDIS_TEST.port,
      workerConcurrency: 1,
      queueName,
      triggerQueueName: triggersFor(queueName),
      services: { logger },
    });
    const triggerQueue = createQueue({ ...REDIS_TEST, name: triggersFor(queueName) });

    try {
      const saved = await createWorkflow({
        name: 'cron through startWorker',
        nodes: [
          { id: 'tick', type: 'cron', config: { pattern: '0 9 * * 1', payload: { report: 'weekly' } } },
          { id: 'step', type: 'transform', config: { mapping: { report: 'payload.report' } } },
        ],
        edges: [{ source: 'tick', target: 'step' }],
      });
      await syncSchedule(triggerQueue, saved);
      const scheduler = await triggerQueue.getJobScheduler(schedulerIdFor(String(saved._id)));
      const tickId = `repeat:${scheduler.key}:${scheduler.next}`;

      await (await triggerQueue.getJob(tickId)).promote();
      const run = await waitForDoc(() => Run.findOne({ triggerKey: tickId }).lean());
      const finished = await waitForRun(run._id);

      expect(finished).toMatchObject({
        status: 'success',
        trigger: 'cron',
        input: { scheduledAt: new Date(scheduler.next).toISOString(), payload: { report: 'weekly' } },
      });
      expect(lines).toContain(`info: cron tick: run ${run._id} started`);
    } finally {
      await triggerQueue.close();
      await stop();
      await removeWorkerQueues(queueName);
    }
  }, WORKER_TEST_MS);

  it('passes the real record service: a Database Write run leaves one row in records', async () => {
    const queueName = uniqueQueueName('test-worker-db-write');
    const { queue, stop } = await startWorker({
      mongodbUri: mongo.getUri('worker-db-write-test'),
      redisHost: REDIS_TEST.host,
      redisPort: REDIS_TEST.port,
      workerConcurrency: 1,
      queueName,
      triggerQueueName: triggersFor(queueName),
    });

    try {
      const saved = await createWorkflow({
        name: 'database write test',
        nodes: [
          { id: 'start', type: 'manual' },
          { id: 'save', type: 'databaseWrite', config: { table: 'orders' } },
        ],
        edges: [{ source: 'start', target: 'save' }],
      });
      const { run } = await startRun(String(saved._id), { orderId: 'A1' }, { queue });

      const finished = await waitForRun(run._id);
      expect(finished.status).toBe('success');
      const rows = await Record.find({ runId: run._id }).lean();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ nodeId: 'save', table: 'orders', data: { orderId: 'A1' } });
    } finally {
      await stop();
      await removeWorkerQueues(queueName);
    }
  }, WORKER_TEST_MS);

  async function runWeatherWorkflow({ allowLocalHttp, label }) {
    const queueName = uniqueQueueName(`test-worker-http-${label}`);
    const mock = await startMockApi({ port: 0 });
    const options = {
      mongodbUri: mongo.getUri(`worker-http-${label}-test`),
      redisHost: REDIS_TEST.host,
      redisPort: REDIS_TEST.port,
      workerConcurrency: 1,
      queueName,
      triggerQueueName: triggersFor(queueName),
    };
    if (allowLocalHttp !== undefined) options.allowLocalHttp = allowLocalHttp;
    const { queue, stop } = await startWorker(options);

    try {
      const saved = await createWorkflow({
        name: `http request test ${label}`,
        nodes: [
          { id: 'start', type: 'manual' },
          { id: 'weather', type: 'httpRequest', config: { method: 'GET', url: `${mock.url}/weather`, query: { city: 'city' } } },
        ],
        edges: [{ source: 'start', target: 'weather' }],
      });
      const { run } = await startRun(String(saved._id), { city: 'Delhi' }, { queue });
      const finished = await waitForRun(run._id);
      const weather = await NodeRun.findOne({ runId: run._id, nodeId: 'weather' }).lean();
      return { finished, weather };
    } finally {
      await stop();
      await mock.close();
      await removeWorkerQueues(queueName);
    }
  }

  it('passes the real HTTP client, blocking loopback by default: the request fails at once', async () => {
    const { finished, weather } = await runWeatherWorkflow({ label: 'blocked' });

    expect(finished.status).toBe('failed');
    expect(weather).toMatchObject({
      state: 'failed',
      attempts: 1,
      error: { name: 'PermanentNodeError', message: 'blocked address 127.0.0.1: loopback (127.0.0.0/8)' },
    });
  }, WORKER_TEST_MS);

  it('with allowLocalHttp true the same request reaches the mock API and the run succeeds', async () => {
    const { finished, weather } = await runWeatherWorkflow({ allowLocalHttp: true, label: 'allowed' });

    expect(finished.status).toBe('success');
    expect(weather.output).toEqual({ status: 200, body: { city: 'Delhi', temperature: 40, unit: 'C' } });
  }, WORKER_TEST_MS);

  it('without smtp no email service is wired: a Send Email node fails at once', async () => {
    const queueName = uniqueQueueName('test-worker-no-smtp');
    const { queue, stop } = await startWorker({
      mongodbUri: mongo.getUri('worker-no-smtp-test'),
      redisHost: REDIS_TEST.host,
      redisPort: REDIS_TEST.port,
      workerConcurrency: 1,
      queueName,
      triggerQueueName: triggersFor(queueName),
    });

    try {
      const saved = await createWorkflow({
        name: 'send email without smtp',
        nodes: [
          { id: 'start', type: 'manual' },
          { id: 'notify', type: 'sendEmail', config: { to: 'ops@example.com', subject: 'Hi' } },
        ],
        edges: [{ source: 'start', target: 'notify' }],
      });
      const { run } = await startRun(String(saved._id), { orderId: 'A1' }, { queue });

      const finished = await waitForRun(run._id);
      expect(finished.status).toBe('failed');
      const notify = await NodeRun.findOne({ runId: run._id, nodeId: 'notify' }).lean();
      expect(notify).toMatchObject({
        state: 'failed',
        attempts: 1,
        error: { name: 'PermanentNodeError', message: 'Send Email: no email service configured' },
      });
    } finally {
      await stop();
      await removeWorkerQueues(queueName);
    }
  }, WORKER_TEST_MS);

  it('Redis not reachable: RedisConnectError with the Memurai hint, and MongoDB is disconnected again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const err = await startWorker({
      mongodbUri: mongo.getUri('worker-test'),
      redisHost: REDIS_TEST.host,
      redisPort: UNUSED_PORT,
      redisTimeoutMS: 500,
      workerConcurrency: 1,
      queueName: uniqueQueueName('test-worker-down'),
      triggerQueueName: uniqueQueueName('test-worker-down-triggers'),
    }).catch((e) => e);

    expect(err).toBeInstanceOf(RedisConnectError);
    expect(err.message).toMatch(
      new RegExp(`^could not connect to Redis at 127\\.0\\.0\\.1:${UNUSED_PORT} \\(.+\\)\\. Is Memurai running\\? net start memurai$`),
    );
    expect(mongoose.connection.readyState).toBe(0);
  });
});

describe('worker/index.js as a real process', () => {
  it('exits with code 1 and a clear message when MONGODB_URI is missing', () => {
    const env = { ...process.env };
    delete env.MONGODB_URI;
    const result = spawnSync(process.execPath, ['worker/index.js'], {
      cwd: root,
      env,
      encoding: 'utf8',
      timeout: PROCESS_TEST_TIMEOUT_MS,
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('MONGODB_URI is required');
  }, PROCESS_TEST_TIMEOUT_MS);
});
