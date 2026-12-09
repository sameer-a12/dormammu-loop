import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { startServer } from '../server/server.js';
import { DbConnectError } from '../server/db.js';
import { RedisConnectError } from '../server/queue.js';
import { useRedis, REDIS_TEST } from './helpers/redis.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const PROCESS_TEST_TIMEOUT_MS = 20_000;
const UNUSED_PORT = 6390;
const redisSettings = { redisHost: REDIS_TEST.host, redisPort: REDIS_TEST.port };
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
    const { server, port, queue, stop } = await startServer({
      port: 0,
      mongodbUri: mongo.getUri('server-test'),
      ...redisSettings,
    });
    expect(queue.opts.connection.enableOfflineQueue).toBe(false);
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
    expect(mongoose.connection.readyState).toBe(0);
    await expect(fetch(`http://127.0.0.1:${port}/api/workflows`)).rejects.toThrow();
  });

  it('a wrong URI fails with DbConnectError and never shows the password', async () => {
    const err = await startServer({
      port: 0,
      mongodbUri: 'mongodb://alice:s3cret@127.0.0.1:1/x',
      serverSelectionTimeoutMS: 500,
      ...redisSettings,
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
