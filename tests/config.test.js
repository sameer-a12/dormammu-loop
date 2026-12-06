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
    expect(loadConfig({ PORT: '5000', MONGODB_URI: URI })).toEqual({ port: 5000, mongodbUri: URI });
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
