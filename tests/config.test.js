import { describe, it, expect } from 'vitest';
import { loadConfig, ConfigError } from '../server/config.js';

const URI = 'mongodb+srv://alice:s3cretPass@cluster0.example.mongodb.net/dormammu-loop';

function problemsOf(env) {
  try { 
    loadConfig(env);
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return err.problems;
  }
  throw new Error('expected loadConfig to throw');
}

describe('loadConfig', () => {
  it('reads PORT and MONGODB_URI', () => {
    expect(loadConfig({ PORT: '5000', MONGODB_URI: URI })).toEqual({
      port: 5000,
      mongodbUri: URI,
      redisHost: '127.0.0.1',
      redisPort: 6379,
      workerConcurrency: 5,
    });
  });

  it('uses port 4000 when PORT is missing or empty, and returns a frozen object', () => {
    const config = loadConfig({ MONGODB_URI: URI });
    expect(config.port).toBe(4000);
    expect(loadConfig({ PORT: '', MONGODB_URI: URI }).port).toBe(4000);
    expect(Object.isFrozen(config)).toBe(true);
  });

  it('accepts a plain mongodb:// URI', () => {
    expect(loadConfig({ MONGODB_URI: 'mongodb://127.0.0.1:27017/x' }).mongodbUri).toBe('mongodb://127.0.0.1:27017/x');
  });

  it.each(['abc', '40o0', '0', '70000', '-1', '3.5'])('rejects PORT "%s"', (port) => {
    expect(problemsOf({ PORT: port, MONGODB_URI: URI })).toEqual(['PORT must be a whole number from 1 to 65535']);
  });

  it('requires MONGODB_URI', () => {
    expect(problemsOf({})).toEqual(['MONGODB_URI is required']);
    expect(problemsOf({ MONGODB_URI: '   ' })).toEqual(['MONGODB_URI is required']);
  });

  it('rejects a URI with the wrong scheme', () => {
    expect(problemsOf({ MONGODB_URI: 'http://alice:s3cretPass@example.com' })).toEqual([
      'MONGODB_URI must start with "mongodb://" or "mongodb+srv://"',
    ]);
  });

  it('reports every problem at once', () => {
    expect(problemsOf({ PORT: 'abc' })).toEqual([
      'PORT must be a whole number from 1 to 65535',
      'MONGODB_URI is required',
    ]);
  });

  it('never puts the URI or its password in the error message', () => {
    let message = '';
    try {
      loadConfig({ PORT: 'x', MONGODB_URI: 'postgres://alice:s3cretPass@example.com' });
    } catch (err) {
      message = err.message;
    }
    expect(message).toMatch(/^Config error:\n {2}- PORT/);
    expect(message).not.toContain('s3cretPass');
    expect(message).not.toContain('example.com');
  });
});

describe('loadConfig: Redis and worker settings', () => {
  it('uses 127.0.0.1, 6379 and concurrency 5 when the values are missing or empty', () => {
    const expected = { redisHost: '127.0.0.1', redisPort: 6379, workerConcurrency: 5 };
    expect(loadConfig({ MONGODB_URI: URI })).toMatchObject(expected);
    expect(
      loadConfig({ MONGODB_URI: URI, REDIS_HOST: '  ', REDIS_PORT: '', WORKER_CONCURRENCY: '' }),
    ).toMatchObject(expected);
  });

  it('reads REDIS_HOST, REDIS_PORT and WORKER_CONCURRENCY', () => {
    const config = loadConfig({
      MONGODB_URI: URI,
      REDIS_HOST: ' redis.local ',
      REDIS_PORT: '6380',
      WORKER_CONCURRENCY: '12',
    });
    expect(config).toMatchObject({ redisHost: 'redis.local', redisPort: 6380, workerConcurrency: 12 });
  });

  it('accepts WORKER_CONCURRENCY 1 and 100', () => {
    expect(loadConfig({ MONGODB_URI: URI, WORKER_CONCURRENCY: '1' }).workerConcurrency).toBe(1);
    expect(loadConfig({ MONGODB_URI: URI, WORKER_CONCURRENCY: '100' }).workerConcurrency).toBe(100);
  });

  it.each(['abc', '0', '70000', '3.5', '-1'])('rejects REDIS_PORT "%s"', (value) => {
    expect(problemsOf({ MONGODB_URI: URI, REDIS_PORT: value })).toEqual([
      'REDIS_PORT must be a whole number from 1 to 65535',
    ]);
  });

  it.each(['0', 'abc', '2.5', '101', '-3'])('rejects WORKER_CONCURRENCY "%s"', (value) => {
    expect(problemsOf({ MONGODB_URI: URI, WORKER_CONCURRENCY: value })).toEqual([
      'WORKER_CONCURRENCY must be a whole number from 1 to 100',
    ]);
  });

  it('reports the new problems together with the old ones', () => {
    expect(problemsOf({ PORT: 'x', REDIS_PORT: 'y', WORKER_CONCURRENCY: 'z' })).toEqual([
      'PORT must be a whole number from 1 to 65535',
      'MONGODB_URI is required',
      'REDIS_PORT must be a whole number from 1 to 65535',
      'WORKER_CONCURRENCY must be a whole number from 1 to 100',
    ]);
  });
});
