import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createMockApi, startMockApi, MAX_SLOW_MS } from './mock/mockApi.js';

const app = createMockApi();

describe('mock API: weather', () => {
  it('gives fixed temperatures for known cities, whatever the case', async () => {
    const delhi = await request(app).get('/weather?city=Delhi');
    expect(delhi.status).toBe(200);
    expect(delhi.body).toEqual({ city: 'Delhi', temperature: 40, unit: 'C' });

    expect((await request(app).get('/weather?city=London')).body).toEqual({ city: 'London', temperature: 18, unit: 'C' });
    expect((await request(app).get('/weather?city=delhi')).body.temperature).toBe(40);
  });

  it('a missing or empty city is 400, an unknown city is 404', async () => {
    for (const path of ['/weather', '/weather?city=', '/weather?city=%20']) {
      const res = await request(app).get(path);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'city is required' });
    }
    const unknown = await request(app).get('/weather?city=Paris');
    expect(unknown.status).toBe(404);
    expect(unknown.body).toEqual({ error: 'unknown city "Paris"' });
  });

  it('a city that is not one string (given twice) is 400', async () => {
    const res = await request(app).get('/weather?city=Delhi&city=Oslo');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'city must be given once' });
  });
});

describe('mock API: supplier prices', () => {
  it('supplier A is 120 and supplier B is 110 for any product; a missing product is 400', async () => {
    expect((await request(app).get('/supplier-a/price?product=widget')).body).toEqual({
      supplier: 'supplierA',
      product: 'widget',
      price: 120,
    });
    expect((await request(app).get('/supplier-b/price?product=widget')).body).toEqual({
      supplier: 'supplierB',
      product: 'widget',
      price: 110,
    });
    const missing = await request(app).get('/supplier-a/price');
    expect(missing.status).toBe(400);
    expect(missing.body).toEqual({ error: 'product is required' });
  });
});

describe('mock API: slow', () => {
  it('waits at least ms, then answers', async () => {
    const started = Date.now();
    const res = await request(app).get('/slow?ms=50');
    expect(Date.now() - started).toBeGreaterThanOrEqual(50);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ waitedMs: 50 });
  });

  it.each(['/slow', `/slow?ms=${MAX_SLOW_MS + 1}`, '/slow?ms=-1', '/slow?ms=1.5', '/slow?ms=abc', '/slow?ms=1&ms=2'])(
    '%s is 400',
    async (path) => {
      expect(MAX_SLOW_MS).toBe(60000);
      const res = await request(app).get(path);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: 'ms must be a whole number from 0 to 60000' });
    },
  );
});

describe('mock API: other paths', () => {
  it('an unknown path or method is a JSON 404', async () => {
    for (const res of [await request(app).get('/nope'), await request(app).post('/weather?city=Delhi')]) {
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: 'not found' });
    }
  });
});

describe('startMockApi', () => {
  it('listens on 127.0.0.1, answers real requests, and close() ends a slow request still open', async () => {
    const { url, close } = await startMockApi({ port: 0 });
    let closed = false;
    try {
      expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const res = await fetch(`${url}/weather?city=Oslo`);
      expect(await res.json()).toEqual({ city: 'Oslo', temperature: 5, unit: 'C' });

      const slow = fetch(`${url}/slow?ms=${MAX_SLOW_MS}`).catch((err) => err);
      await new Promise((resolve) => setTimeout(resolve, 50));
      const started = Date.now();
      await close();
      closed = true;
      expect(Date.now() - started).toBeLessThan(1000);
      expect(await slow).toBeInstanceOf(Error);
    } finally {
      if (!closed) await close();
    }
  });
});
