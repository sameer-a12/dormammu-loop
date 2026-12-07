import { randomUUID } from 'node:crypto';
import { beforeAll, afterAll } from 'vitest';
import { Redis } from 'ioredis';

export const REDIS_TEST = Object.freeze({ host: '127.0.0.1', port: 6379 });

const CONNECT_TIMEOUT_MS = 2000;

export async function connectRedis({ host = REDIS_TEST.host, port = REDIS_TEST.port } = {}) {
  const client = new Redis({
    host,
    port,
    lazyConnect: true,
    connectTimeout: CONNECT_TIMEOUT_MS,
    commandTimeout: CONNECT_TIMEOUT_MS,
    retryStrategy: () => null,
    maxRetriesPerRequest: 0,
    enableOfflineQueue: false,
  });

  let lastError = null;
  client.on('error', (err) => {
    lastError = err;
  });

  try {
    await client.connect();
    await client.ping();
    return client;
  } catch (err) {
    client.disconnect();
    const reason = lastError?.code ?? lastError?.message ?? err.message;
    throw new Error(
      `Redis is not reachable at ${host}:${port} (${reason}). Is Memurai running? net start memurai`,
    );
  }
}

export function useRedis() {
  const redis = { client: null };

  beforeAll(async () => {
    redis.client = await connectRedis();
  });

  afterAll(async () => {
    await redis.client?.quit();
  });

  return redis;
}

export function uniqueQueueName(prefix) {
  return `${prefix}-${randomUUID()}`;
}

export async function removeQueue(queue) {
  await queue.obliterate({ force: true });
  await queue.close();
}
