import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createQueue, deadLetterQueueName, RedisConnectError } from '../server/queue.js';
import { startWorker } from '../worker/nodeWorker.js';
import { useRedis, REDIS_TEST, uniqueQueueName, removeQueue } from './helpers/redis.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const PROCESS_TEST_TIMEOUT_MS = 20_000;
const UNUSED_PORT = 6390;
let mongo;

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
    const { worker, queue, deadLetters, stop } = await startWorker({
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

      const first = stop();
      expect(stop()).toBe(first);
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
