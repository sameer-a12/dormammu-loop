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
      allowLocalHttp: false,
      smtp: null,
      basicAuth: null,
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

describe('loadConfig: ALLOW_LOCAL_HTTP', () => {
  it('is false when missing or empty', () => {
    expect(loadConfig({ MONGODB_URI: URI }).allowLocalHttp).toBe(false);
    expect(loadConfig({ MONGODB_URI: URI, ALLOW_LOCAL_HTTP: '  ' }).allowLocalHttp).toBe(false);
  });

  it.each([
    ['true', true],
    ['TRUE', true],
    [' True ', true],
    ['false', false],
    ['FALSE', false],
  ])('reads "%s" as %s', (value, expected) => {
    expect(loadConfig({ MONGODB_URI: URI, ALLOW_LOCAL_HTTP: value }).allowLocalHttp).toBe(expected);
  });

  it.each(['yes', '1', 'on', 'truee'])('rejects "%s" instead of treating it as false', (value) => {
    expect(problemsOf({ MONGODB_URI: URI, ALLOW_LOCAL_HTTP: value })).toEqual([
      'ALLOW_LOCAL_HTTP must be "true" or "false"',
    ]);
  });
});

describe('loadConfig: SMTP', () => {
  const SMTP = { SMTP_USER: 'login@smtp-brevo.com', SMTP_PASS: 'xsmtpsib-Secret123', EMAIL_FROM: 'me@example.com' };

  it('is null when SMTP_USER, SMTP_PASS and EMAIL_FROM are all missing or empty', () => {
    expect(loadConfig({ MONGODB_URI: URI }).smtp).toBeNull();
    expect(loadConfig({ MONGODB_URI: URI, SMTP_USER: '', SMTP_PASS: ' ', EMAIL_FROM: '' }).smtp).toBeNull();
    expect(loadConfig({ MONGODB_URI: URI, SMTP_HOST: 'smtp.example.com', SMTP_PORT: '2525' }).smtp).toBeNull();
  });

  it('with all three set, uses the Brevo host and port 587 by default', () => {
    expect(loadConfig({ MONGODB_URI: URI, ...SMTP }).smtp).toEqual({
      host: 'smtp-relay.brevo.com',
      port: 587,
      user: 'login@smtp-brevo.com',
      pass: 'xsmtpsib-Secret123',
      from: 'me@example.com',
    });
  });

  it('reads SMTP_HOST and SMTP_PORT, and trims every value', () => {
    const smtp = loadConfig({
      MONGODB_URI: URI,
      SMTP_HOST: ' smtp.example.com ',
      SMTP_PORT: ' 465 ',
      SMTP_USER: ' user ',
      SMTP_PASS: ' pass ',
      EMAIL_FROM: ' me@example.com ',
    }).smtp;
    expect(smtp).toEqual({ host: 'smtp.example.com', port: 465, user: 'user', pass: 'pass', from: 'me@example.com' });
    expect(Object.isFrozen(smtp)).toBe(true);
  });

  it('partly configured is a config error that names the missing variables', () => {
    expect(problemsOf({ MONGODB_URI: URI, SMTP_USER: 'u' })).toEqual([
      'SMTP is partly configured, missing: SMTP_PASS, EMAIL_FROM',
    ]);
    expect(problemsOf({ MONGODB_URI: URI, SMTP_USER: 'u', SMTP_PASS: 'p', EMAIL_FROM: '  ' })).toEqual([
      'SMTP is partly configured, missing: EMAIL_FROM',
    ]);
  });

  it('never shows the password or user in a config error', () => {
    let message;
    try {
      loadConfig({ MONGODB_URI: URI, SMTP_USER: 'secret-login', SMTP_PASS: 'xsmtpsib-Secret123' });
    } catch (err) {
      message = err.message;
    }
    expect(message).toContain('SMTP is partly configured, missing: EMAIL_FROM');
    expect(message).not.toContain('xsmtpsib-Secret123');
    expect(message).not.toContain('secret-login');
  });

  it.each(['me', 'Me <me@example.com>', '<verified-sender@example.com>', 'a@b.c, d@e.f'])(
    'rejects EMAIL_FROM "%s"',
    (from) => {
      expect(problemsOf({ MONGODB_URI: URI, ...SMTP, EMAIL_FROM: from })).toEqual([
        'EMAIL_FROM must be one plain email address',
      ]);
    },
  );

  it.each(['0', '65536', 'abc', '58.7'])('rejects SMTP_PORT "%s", even when SMTP is not configured', (port) => {
    expect(problemsOf({ MONGODB_URI: URI, SMTP_PORT: port })).toEqual(['SMTP_PORT must be a whole number from 1 to 65535']);
  });
});
