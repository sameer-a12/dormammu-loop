import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Queue } from 'bullmq';
import { useRedis, connectRedis, REDIS_TEST, uniqueQueueName, removeQueue } from './helpers/redis.js';

const redis = useRedis();

describe('Redis server (Memurai)', () => {
  it('answers PING', async () => {
    expect(await redis.client.ping()).toBe('PONG');
  });

  it('uses maxmemory-policy noeviction', async () => {
    expect(await redis.client.config('GET', 'maxmemory-policy')).toEqual(['maxmemory-policy', 'noeviction']);
  });

  it('has AOF persistence turned on', async () => {
    expect(await redis.client.config('GET', 'appendonly')).toEqual(['appendonly', 'yes']);
    expect(await redis.client.info('persistence')).toMatch(/^aof_enabled:1\r?$/m);
  });
});

describe('connectRedis', () => {
  it('fails within about 2 s with a clear message when nothing listens on the port', async () => {
    const started = Date.now();
    await expect(connectRedis({ port: 6390 })).rejects.toThrow(
      /^Redis is not reachable at 127\.0\.0\.1:6390 \(.+\)\. Is Memurai running\? net start memurai$/,
    );
    expect(Date.now() - started).toBeLessThan(2500);
  });
});

describe('BullMQ with ioredis 6 and Memurai', () => {
  let queue;

  beforeAll(() => {
    queue = new Queue(uniqueQueueName('test-redis'), { connection: { ...REDIS_TEST } });
  });

  afterAll(async () => {
    await removeQueue(queue);
  });

  it('adds a job with a fixed id and reads it back', async () => {
    const job = await queue.add('node', { runId: 'run1', nodeId: 'A' }, { jobId: 'run1-A' });
    expect(job.id).toBe('run1-A');

    const stored = await queue.getJob('run1-A');
    expect(stored.data).toEqual({ runId: 'run1', nodeId: 'A' });
  });

  it('ignores a second add with the same jobId', async () => {
    await queue.add('node', { runId: 'run2', nodeId: 'A' }, { jobId: 'run2-A' });
    const again = await queue.add('node', { runId: 'run2', nodeId: 'CHANGED' }, { jobId: 'run2-A' });

    expect(again.id).toBe('run2-A');
    expect((await queue.getJob('run2-A')).data).toEqual({ runId: 'run2', nodeId: 'A' });
    const ids = (await queue.getJobs(['waiting'])).map((job) => job.id);
    expect(ids.filter((id) => id === 'run2-A')).toHaveLength(1);
  });

  it('rejects a job id that contains ":"', async () => {
    await expect(queue.add('node', {}, { jobId: 'run3:A' })).rejects.toThrow('Custom Id cannot contain :');
  });
});
