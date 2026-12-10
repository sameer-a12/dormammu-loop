import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createQueue, deadLetterQueueName, RedisConnectError } from '../server/queue.js';
import { createWorkflow } from '../server/services/workflowService.js';
import { startRun } from '../server/services/runService.js';
import { startWorker } from '../worker/nodeWorker.js';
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
    const { worker, queue, deadLetters, recovery, stop } = await startWorker({
      mongodbUri: mongo.getUri('worker-test'),
      redisHost: REDIS_TEST.host,
      redisPort: REDIS_TEST.port,
      workerConcurrency: 3,
      queueName,
    });

    try {
      expect(queue.name).toBe(queueName);
      expect(worker.name).toBe(queueName);
      expect(worker.concurrency).toBe(3);
      expect(queue.opts.connection).not.toHaveProperty('enableOfflineQueue');
      expect(deadLetters.name).toBe(`${queueName}-dlq`);
      expect(deadLetters.opts.connection).not.toHaveProperty('enableOfflineQueue');
      expect(mongoose.connection.readyState).toBe(1);
      await worker.waitUntilReady();
      expect(worker.isRunning()).toBe(true);
      expect(recovery.isStopped()).toBe(false);

      const first = stop();
      expect(stop()).toBe(first);
      expect(recovery.isStopped()).toBe(true);
      await first;

      expect(worker.closed).toBe(true);
      expect(queue.closed).toBe(true);
      expect(deadLetters.closed).toBe(true);
      expect(mongoose.connection.readyState).toBe(0);
    } finally {
      await stop();
      await removeQueue(createQueue({ ...REDIS_TEST, name: queueName }));
      await removeQueue(createQueue({ ...REDIS_TEST, name: deadLetterQueueName(queueName) }));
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
      await removeQueue(createQueue({ ...REDIS_TEST, name: queueName }));
      await removeQueue(createQueue({ ...REDIS_TEST, name: deadLetterQueueName(queueName) }));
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
