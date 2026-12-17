import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.js';

const PAGE = '<!doctype html><title>client build</title>';
const unusedQueue = { name: 'unused' };

let clientDir = null;

beforeAll(async () => {
  clientDir = await mkdtemp(join(tmpdir(), 'dormammu-client-'));
  await writeFile(join(clientDir, 'index.html'), PAGE);
});

afterAll(async () => {
  if (clientDir) await rm(clientDir, { recursive: true, force: true });
});

describe('serving the client build', () => {
  it('serves index.html at /', async () => {
    const app = createApp({ queue: unusedQueue, triggerQueue: unusedQueue, clientDir });
    const res = await request(app).get('/');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/html/);
    expect(res.text).toBe(PAGE);
  });

  it('an unknown API path is still the JSON 404', async () => {
    const app = createApp({ queue: unusedQueue, triggerQueue: unusedQueue, clientDir });
    const res = await request(app).get('/api/nope');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { code: 'ROUTE_NOT_FOUND', message: 'route not found' } });
  });
});
