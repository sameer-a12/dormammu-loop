import { describe, it, expect, vi } from 'vitest';
import { httpRequest, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS } from '../shared/executors/httpRequest.js';
import { executors } from '../shared/executors/index.js';
import { PermanentNodeError, HttpTimeoutError } from '../shared/nodeErrors.js';

const WEATHER = 'http://127.0.0.1:4001/weather';
const OK_JSON = { status: 200, contentType: 'application/json', text: '{"ok":true}' };

function fakeHttp(answer = OK_JSON) {
  return {
    request: vi.fn(async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    }),
  };
}

function contextWith(http, extra = {}) {
  return {
    http,
    runId: 'run1',
    nodeId: 'fetch',
    idempotencyKey: 'run1:fetch',
    signal: new AbortController().signal,
    ...extra,
  };
}

async function errorOf(promise) {
  return promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (err) => err,
  );
}

describe('httpRequest: registry', () => {
  it('is registered as the node type httpRequest', () => {
    expect(executors.httpRequest).toBe(httpRequest);
  });

  it('the default timeout is 10000 ms and the maximum is 30000 ms', () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(10000);
    expect(MAX_TIMEOUT_MS).toBe(30000);
  });
});

describe('httpRequest: validateConfig', () => {
  it('accepts a minimal GET and a full POST', () => {
    expect(httpRequest.validateConfig({ method: 'GET', url: WEATHER })).toEqual([]);
    expect(
      httpRequest.validateConfig({
        method: 'POST',
        url: 'https://example.com/orders?source=demo',
        query: { city: 'city', id: 'order.id' },
        headers: { Authorization: 'Bearer abc', 'X-Trace': '' },
        timeoutMs: 30000,
        retries: 2,
      }),
    ).toEqual([]);
    expect(httpRequest.validateConfig({ method: 'GET', url: WEATHER, timeoutMs: 1 })).toEqual([]);
  });

  it('rejects a config that is not an object', () => {
    expect(httpRequest.validateConfig(null)).toEqual(['config must be an object']);
    expect(httpRequest.validateConfig([])).toEqual(['config must be an object']);
  });

  it('method must be exactly GET or POST', () => {
    for (const method of [undefined, 'get', 'PUT', 'DELETE', 1]) {
      expect(httpRequest.validateConfig({ method, url: WEATHER })).toEqual(['"method" must be "GET" or "POST"']);
    }
  });

  it('url must be a valid http or https URL without a username or password', () => {
    const check = (url) => httpRequest.validateConfig({ method: 'GET', url });
    expect(check(undefined)).toEqual(['"url" must be a string']);
    expect(check(42)).toEqual(['"url" must be a string']);
    expect(check('not a url')).toEqual(['"url" is not a valid URL']);
    expect(check('/weather')).toEqual(['"url" is not a valid URL']);
    expect(check('ftp://example.com/file')).toEqual(['"url" must start with http:// or https://']);
    expect(check('file:///etc/passwd')).toEqual(['"url" must start with http:// or https://']);
    expect(check('http://user:pass@example.com/')).toEqual([
      '"url" must not contain a username or password (use a header)',
    ]);
    expect(check('http://user@example.com/')).toEqual([
      '"url" must not contain a username or password (use a header)',
    ]);
  });

  it('query, if given, must be a non-empty object of dot paths', () => {
    const check = (query) => httpRequest.validateConfig({ method: 'GET', url: WEATHER, query });
    expect(check(['city'])).toEqual(['"query" must be an object']);
    expect(check(null)).toEqual(['"query" must be an object']);
    expect(check({})).toEqual(['"query" must have at least one parameter']);
    expect(check({ a: '', b: 'x..y', c: 3 })).toEqual([
      'query "a": path must be a non-empty dot path',
      'query "b": path must be a non-empty dot path',
      'query "c": path must be a non-empty dot path',
    ]);
  });

  it('headers must be an object with valid names and string values without line breaks', () => {
    const check = (headers) => httpRequest.validateConfig({ method: 'GET', url: WEATHER, headers });
    expect(check(['x'])).toEqual(['"headers" must be an object']);
    expect(check({ 'Bad Header': 'x' })).toEqual(['header "Bad Header": not a valid header name']);
    expect(check({ 'a:b': 'x' })).toEqual(['header "a:b": not a valid header name']);
    expect(check({ 'X-Num': 5 })).toEqual(['header "X-Num": value must be a string without line breaks']);
    expect(check({ 'X-A': 'one\r\nX-Injected: yes' })).toEqual([
      'header "X-A": value must be a string without line breaks',
    ]);
    expect(check({ 'X-B': 'a\nb' })).toEqual(['header "X-B": value must be a string without line breaks']);
    expect(check({ 'X-C': 'a\0b' })).toEqual(['header "X-C": value must be a string without line breaks']);
  });

  it('rejects headers that only the HTTP client may set, in any case', () => {
    const check = (headers) => httpRequest.validateConfig({ method: 'GET', url: WEATHER, headers });
    expect(check({ Host: 'evil.example' })).toEqual(['header "Host": may not be set']);
    expect(check({ 'content-length': '5' })).toEqual(['header "content-length": may not be set']);
    expect(check({ 'Transfer-Encoding': 'chunked' })).toEqual(['header "Transfer-Encoding": may not be set']);
    expect(check({ CONNECTION: 'close' })).toEqual(['header "CONNECTION": may not be set']);
  });

  it('rejects two header names that differ only in case', () => {
    expect(
      httpRequest.validateConfig({
        method: 'POST',
        url: WEATHER,
        headers: { 'Content-Type': 'text/plain', 'content-type': 'application/json' },
      }),
    ).toEqual(['headers "Content-Type" and "content-type" differ only in case']);
  });

  it('timeoutMs, if given, must be a whole number from 1 to 30000', () => {
    for (const timeoutMs of [0, -1, 30001, 1.5, '100', null]) {
      expect(httpRequest.validateConfig({ method: 'GET', url: WEATHER, timeoutMs })).toEqual([
        '"timeoutMs" must be a whole number from 1 to 30000',
      ]);
    }
  });

  it('lists every problem at once', () => {
    expect(httpRequest.validateConfig({ method: 'PUT', url: 'ftp://x', timeoutMs: 0 })).toEqual([
      '"method" must be "GET" or "POST"',
      '"url" must start with http:// or https://',
      '"timeoutMs" must be a whole number from 1 to 30000',
    ]);
  });
});

describe('httpRequest: execute, request building', () => {
  it('a bad config at run time is a PermanentNodeError and nothing is sent', async () => {
    const http = fakeHttp();
    const err = await errorOf(httpRequest.execute({}, { method: 'PUT', url: WEATHER }, contextWith(http)));
    expect(err).toBeInstanceOf(PermanentNodeError);
    expect(err.message).toBe('HTTP Request: invalid config: "method" must be "GET" or "POST"');
    expect(http.request).not.toHaveBeenCalled();
  });

  it('no HTTP service in the context is a PermanentNodeError', async () => {
    for (const http of [undefined, {}, { request: 'no' }]) {
      const err = await errorOf(httpRequest.execute({}, { method: 'GET', url: WEATHER }, contextWith(http)));
      expect(err).toBeInstanceOf(PermanentNodeError);
      expect(err.message).toBe('HTTP Request: no HTTP service configured');
    }
  });

  it('GET sends no body and no extra headers, with the default timeout and the node signal', async () => {
    const http = fakeHttp();
    const context = contextWith(http);

    const output = await httpRequest.execute({ city: 'Delhi' }, { method: 'GET', url: WEATHER }, context);

    expect(output).toEqual({ status: 200, body: { ok: true } });
    expect(http.request).toHaveBeenCalledTimes(1);
    expect(http.request.mock.calls[0][0]).toEqual({
      method: 'GET',
      url: WEATHER,
      headers: {},
      body: undefined,
      timeoutMs: 10000,
      signal: context.signal,
    });
  });

  it('passes the configured timeoutMs and headers, and does not change the config', async () => {
    const http = fakeHttp();
    const config = { method: 'GET', url: WEATHER, headers: { Authorization: 'Bearer abc' }, timeoutMs: 2500 };

    await httpRequest.execute({}, config, contextWith(http));

    const call = http.request.mock.calls[0][0];
    expect(call.timeoutMs).toBe(2500);
    expect(call.headers).toEqual({ Authorization: 'Bearer abc' });
    expect(call.headers).not.toBe(config.headers);
    expect(config.headers).toEqual({ Authorization: 'Bearer abc' });
  });

  it('query reads values from the input and turns numbers and booleans into text', async () => {
    const http = fakeHttp();
    const config = { method: 'GET', url: WEATHER, query: { city: 'city', id: 'order.id', hot: 'flags.hot' } };

    await httpRequest.execute({ city: 'Delhi', order: { id: 7 }, flags: { hot: true } }, config, contextWith(http));

    const sent = new URL(http.request.mock.calls[0][0].url);
    expect(sent.origin + sent.pathname).toBe(WEATHER);
    expect(Object.fromEntries(sent.searchParams)).toEqual({ city: 'Delhi', id: '7', hot: 'true' });
  });

  it('query wins over the same name in the URL; other fixed parameters are kept', async () => {
    const http = fakeHttp();
    const config = { method: 'GET', url: `${WEATHER}?city=Oslo&units=metric`, query: { city: 'city' } };

    await httpRequest.execute({ city: 'Delhi' }, config, contextWith(http));

    const sent = new URL(http.request.mock.calls[0][0].url);
    expect(sent.searchParams.getAll('city')).toEqual(['Delhi']);
    expect(sent.searchParams.get('units')).toBe('metric');
  });

  it('a query value with special characters is encoded as one value and adds no parameter', async () => {
    const http = fakeHttp();
    const config = { method: 'GET', url: WEATHER, query: { city: 'city' } };

    await httpRequest.execute({ city: 'Delhi&admin=true' }, config, contextWith(http));

    const url = http.request.mock.calls[0][0].url;
    expect(url).toBe(`${WEATHER}?city=Delhi%26admin%3Dtrue`);
    const sent = new URL(url);
    expect([...sent.searchParams.keys()]).toEqual(['city']);
    expect(sent.searchParams.get('city')).toBe('Delhi&admin=true');
    expect(sent.searchParams.has('admin')).toBe(false);
  });

  it('a missing query path is a PermanentNodeError and nothing is sent', async () => {
    const http = fakeHttp();
    const config = { method: 'GET', url: WEATHER, query: { city: 'city', id: 'order.id' } };

    const err = await errorOf(httpRequest.execute({ order: {} }, config, contextWith(http)));

    expect(err).toBeInstanceOf(PermanentNodeError);
    expect(err.message).toBe(
      'HTTP Request: query "city": no value at "city" in input; query "id": no value at "order.id" in input',
    );
    expect(http.request).not.toHaveBeenCalled();
  });

  it('a query value that is not a string, number or boolean is a PermanentNodeError', async () => {
    const config = { method: 'GET', url: WEATHER, query: { city: 'city' } };
    for (const city of [null, { name: 'Delhi' }, ['Delhi']]) {
      const http = fakeHttp();
      const err = await errorOf(httpRequest.execute({ city }, config, contextWith(http)));
      expect(err).toBeInstanceOf(PermanentNodeError);
      expect(err.message).toBe('HTTP Request: query "city": value at "city" must be a string, number or boolean');
      expect(http.request).not.toHaveBeenCalled();
    }
  });

  it('POST sends the input as JSON with Content-Type and the Idempotency-Key', async () => {
    const http = fakeHttp();
    const input = { orderId: 'A1', items: [1, 2] };

    await httpRequest.execute(input, { method: 'POST', url: 'http://127.0.0.1:4001/orders' }, contextWith(http));

    const call = http.request.mock.calls[0][0];
    expect(call.method).toBe('POST');
    expect(call.body).toBe(JSON.stringify(input));
    expect(call.headers).toEqual({ 'Content-Type': 'application/json', 'Idempotency-Key': 'run1:fetch' });
  });

  it('POST keeps a Content-Type and Idempotency-Key set in the config, compared in lower case', async () => {
    const http = fakeHttp();
    const headers = { 'content-type': 'application/merge-patch+json', 'IDEMPOTENCY-KEY': 'my-key' };

    await httpRequest.execute({}, { method: 'POST', url: WEATHER, headers }, contextWith(http));

    expect(http.request.mock.calls[0][0].headers).toEqual(headers);
  });
});

describe('httpRequest: execute, status', () => {
  const run = (status, text = '') =>
    httpRequest.execute({}, { method: 'GET', url: WEATHER }, contextWith(fakeHttp({ status, contentType: 'text/plain', text })));

  it('2xx is a success with { status, body }', async () => {
    expect(await run(200, 'hi')).toEqual({ status: 200, body: 'hi' });
    expect(await run(201, 'made')).toEqual({ status: 201, body: 'made' });
    expect(await run(204)).toEqual({ status: 204, body: null });
  });

  it('3xx is a PermanentNodeError, because redirects are not followed', async () => {
    for (const status of [301, 302, 307, 308]) {
      const err = await errorOf(run(status));
      expect(err).toBeInstanceOf(PermanentNodeError);
      expect(err.message).toBe(`HTTP Request: GET 127.0.0.1:4001/weather returned ${status} (redirects are not followed)`);
    }
  });

  it('4xx other than 408 and 429 is a PermanentNodeError', async () => {
    for (const status of [400, 401, 403, 404, 422]) {
      const err = await errorOf(run(status));
      expect(err).toBeInstanceOf(PermanentNodeError);
      expect(err.retryable).toBe(false);
      expect(err.message).toBe(`HTTP Request: GET 127.0.0.1:4001/weather returned ${status}`);
    }
  });

  it('408, 429 and 5xx are plain errors, so the node is retried', async () => {
    for (const status of [408, 429, 500, 502, 503]) {
      const err = await errorOf(run(status));
      expect(err).not.toBeInstanceOf(PermanentNodeError);
      expect(err.name).toBe('Error');
      expect(err.retryable).toBeUndefined();
      expect(err.message).toBe(`HTTP Request: GET 127.0.0.1:4001/weather returned ${status}`);
    }
  });
});

describe('httpRequest: execute, body', () => {
  const run = (contentType, text) =>
    httpRequest.execute({}, { method: 'GET', url: WEATHER }, contextWith(fakeHttp({ status: 200, contentType, text })));

  it('an empty body is null, even for JSON', async () => {
    expect((await run('application/json', '')).body).toBeNull();
    expect((await run(null, '')).body).toBeNull();
  });

  it('JSON types are parsed, ignoring parameters and case', async () => {
    expect((await run('application/json; charset=utf-8', '{"a":1}')).body).toEqual({ a: 1 });
    expect((await run('APPLICATION/JSON', '[1,2]')).body).toEqual([1, 2]);
    expect((await run('application/problem+json', '{"title":"x"}')).body).toEqual({ title: 'x' });
  });

  it('other types and a missing content type keep the text', async () => {
    expect((await run('text/plain', '{"a":1}')).body).toBe('{"a":1}');
    expect((await run('text/html', '<p>hi</p>')).body).toBe('<p>hi</p>');
    expect((await run(null, 'plain')).body).toBe('plain');
  });

  it('invalid JSON with a JSON type is a PermanentNodeError', async () => {
    const err = await errorOf(run('application/json', '{not json'));
    expect(err).toBeInstanceOf(PermanentNodeError);
    expect(err.message).toBe('HTTP Request: GET 127.0.0.1:4001/weather returned invalid JSON');
  });
});

describe('httpRequest: execute, errors', () => {
  it('errors from the HTTP service are passed on unchanged, keeping retryable', async () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:4001'), { code: 'ECONNREFUSED' });
    for (const failure of [new PermanentNodeError('blocked address 10.0.0.1: private'), new HttpTimeoutError(10000), refused]) {
      const err = await errorOf(httpRequest.execute({}, { method: 'GET', url: WEATHER }, contextWith(fakeHttp(failure))));
      expect(err).toBe(failure);
    }
  });

  it('error messages show method, host and path, never the query string or header values', async () => {
    const config = {
      method: 'GET',
      url: 'http://127.0.0.1:4001/weather?token=secret123',
      query: { city: 'city' },
      headers: { Authorization: 'Bearer s3cret' },
    };
    for (const status of [302, 404, 500]) {
      const http = fakeHttp({ status, contentType: 'application/json', text: '{}' });
      const err = await errorOf(httpRequest.execute({ city: 'Delhi' }, config, contextWith(http)));
      expect(err.message).toMatch(/^HTTP Request: GET 127\.0\.0\.1:4001\/weather returned \d+/);
      for (const hidden of ['secret123', 's3cret', 'Delhi', '?', 'token']) {
        expect(err.message).not.toContain(hidden);
      }
    }
  });
});
