import { describe, it, expect, vi, afterEach } from 'vitest';
import http from 'node:http';
import { createHttpClient, createCheckedLookup, MAX_RESPONSE_BYTES } from '../server/services/httpClient.js';
import { PermanentNodeError, HttpTimeoutError, NodeTimeoutError } from '../shared/nodeErrors.js';

const servers = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

async function startServer(handler) {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, headers: req.headers, body });
      handler(req, res, body);
    });
  });
  servers.push(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { port, url: `http://127.0.0.1:${port}`, received };
}

function fakeDns(answers) {
  return vi.fn((hostname, options, callback) => {
    const answer = answers[hostname];
    if (answer instanceof Error) callback(answer);
    else callback(null, answer);
  });
}

const GET = (url, extra = {}) => ({ method: 'GET', url, timeoutMs: 2000, ...extra });

describe('httpClient: requests that are allowed', () => {
  it('returns status, content type and text, and sends the headers', async () => {
    const { url, received } = await startServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end('{"ok":true}');
    });
    const client = createHttpClient({ allowLocalHttp: true });

    const result = await client.request(GET(`${url}/weather?city=Delhi`, { headers: { 'x-test': 'yes' } }));

    expect(result).toEqual({ status: 200, contentType: 'application/json', text: '{"ok":true}' });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ method: 'GET', url: '/weather?city=Delhi' });
    expect(received[0].headers['x-test']).toBe('yes');
  });

  it('a POST sends its body with a content-length', async () => {
    const { url, received } = await startServer((req, res) => res.end());
    const client = createHttpClient({ allowLocalHttp: true });

    const body = JSON.stringify({ name: 'Zoë' });
    const result = await client.request({ method: 'POST', url, body, timeoutMs: 2000 });

    expect(result).toEqual({ status: 200, contentType: null, text: '' });
    expect(received[0].body).toBe(body);
    expect(received[0].headers['content-length']).toBe(String(Buffer.byteLength(body)));
  });

  it('a hostname is resolved once, with all: true, and the request goes to the checked address', async () => {
    const { port, received } = await startServer((req, res) => res.end('hi'));
    const dnsLookup = fakeDns({ 'mock.test': [{ address: '127.0.0.1', family: 4 }] });
    const client = createHttpClient({ allowLocalHttp: true, dnsLookup });

    const result = await client.request(GET(`http://mock.test:${port}/`));

    expect(result.text).toBe('hi');
    expect(dnsLookup).toHaveBeenCalledTimes(1);
    expect(dnsLookup.mock.calls[0][1]).toMatchObject({ all: true });
    expect(received[0].headers.host).toBe(`mock.test:${port}`);
  });

  it('does not follow redirects: a 302 is returned as it is', async () => {
    const { url, received } = await startServer((req, res) => {
      res.writeHead(302, { location: '/elsewhere' });
      res.end();
    });
    const client = createHttpClient({ allowLocalHttp: true });

    expect((await client.request(GET(url))).status).toBe(302);
    expect(received).toHaveLength(1);
  });

  it('returns a 500 instead of throwing: what a status means is the executor\'s job', async () => {
    const { url } = await startServer((req, res) => {
      res.statusCode = 500;
      res.end('broken');
    });
    const client = createHttpClient({ allowLocalHttp: true });

    expect(await client.request(GET(url))).toEqual({ status: 500, contentType: null, text: 'broken' });
  });
});

describe('httpClient: blocked addresses', () => {
  it('without ALLOW_LOCAL_HTTP, localhost and 127.0.0.1 are blocked and no request reaches the server', async () => {
    const { port, received } = await startServer((req, res) => res.end());
    const client = createHttpClient();

    const byName = await client.request(GET(`http://localhost:${port}/`)).catch((e) => e);
    const byIp = await client.request(GET(`http://127.0.0.1:${port}/`)).catch((e) => e);

    expect(byName).toBeInstanceOf(PermanentNodeError);
    expect(byName.message).toMatch(/^blocked address (127\.0\.0\.1|::1): loopback/);
    expect(byIp).toBeInstanceOf(PermanentNodeError);
    expect(byIp.message).toBe('blocked address 127.0.0.1: loopback (127.0.0.0/8)');
    expect(received).toHaveLength(0);
  });

  it.each([
    ['http://10.0.0.1/', 'blocked address 10.0.0.1: private (10.0.0.0/8)'],
    ['http://169.254.169.254/latest/meta-data/', 'blocked address 169.254.169.254: link-local (cloud metadata) (169.254.0.0/16)'],
    ['http://0x7f.1/', 'blocked address 127.0.0.1: loopback (127.0.0.0/8)'],
    ['http://[::1]/', 'blocked address ::1: loopback (::1/128)'],
    ['http://[::ffff:127.0.0.1]/', 'blocked address ::ffff:7f00:1: loopback (127.0.0.0/8)'],
  ])('an IP literal is checked before connecting: %s', async (url, message) => {
    const dnsLookup = vi.fn();
    const client = createHttpClient({ dnsLookup });

    const err = await client.request(GET(url)).catch((e) => e);

    expect(err).toBeInstanceOf(PermanentNodeError);
    expect(err.message).toBe(message);
    expect(dnsLookup).not.toHaveBeenCalled();
  });

  it('ALLOW_LOCAL_HTTP allows loopback only: private and metadata addresses stay blocked', async () => {
    const client = createHttpClient({ allowLocalHttp: true });
    const err = await client.request(GET('http://192.168.1.1/')).catch((e) => e);
    expect(err).toBeInstanceOf(PermanentNodeError);
    expect(err.message).toBe('blocked address 192.168.1.1: private (192.168.0.0/16)');
  });

  it('a name with one public and one blocked address blocks the whole request', async () => {
    const dnsLookup = fakeDns({
      'mixed.test': [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.1', family: 4 },
      ],
    });
    const client = createHttpClient({ dnsLookup });

    const err = await client.request(GET('http://mixed.test/')).catch((e) => e);

    expect(err).toBeInstanceOf(PermanentNodeError);
    expect(err.message).toBe('blocked address 10.0.0.1: private (10.0.0.0/8)');
  });

  it('only http and https are allowed', async () => {
    const err = await createHttpClient().request(GET('ftp://example.com/')).catch((e) => e);
    expect(err).toBeInstanceOf(PermanentNodeError);
    expect(err.message).toBe('only http and https URLs are allowed (got ftp:)');
  });
});

describe('httpClient: the checked lookup', () => {
  const answers = {
    'two.test': [
      { address: '93.184.216.34', family: 4 },
      { address: '2606:4700::1111', family: 6 },
    ],
  };

  it('answers with the checked array when asked with all: true', async () => {
    const lookup = createCheckedLookup({ dnsLookup: fakeDns(answers) });
    const callback = vi.fn();
    lookup('two.test', { all: true }, callback);
    expect(callback).toHaveBeenCalledWith(null, answers['two.test']);
  });

  it('answers with the first checked address when asked without all', async () => {
    const lookup = createCheckedLookup({ dnsLookup: fakeDns(answers) });
    const callback = vi.fn();
    lookup('two.test', {}, callback);
    expect(callback).toHaveBeenCalledWith(null, '93.184.216.34', 4);
  });

  it('passes a DNS error on unchanged, so it stays retryable', async () => {
    const notFound = Object.assign(new Error('getaddrinfo ENOTFOUND nope.test'), { code: 'ENOTFOUND' });
    const client = createHttpClient({ dnsLookup: fakeDns({ 'nope.test': notFound }) });

    const err = await client.request(GET('http://nope.test/')).catch((e) => e);

    expect(err).toBe(notFound);
    expect(err).not.toBeInstanceOf(PermanentNodeError);
  });
});

describe('httpClient: timeout and the node signal', () => {
  it('a server that never answers gives a retryable HttpTimeoutError', async () => {
    const { url } = await startServer(() => {});
    const client = createHttpClient({ allowLocalHttp: true });

    const err = await client.request(GET(url, { timeoutMs: 50 })).catch((e) => e);

    expect(err).toBeInstanceOf(HttpTimeoutError);
    expect(err.message).toBe('request timed out after 50 ms');
    expect(err.retryable).toBe(true);
  });

  it('the timeout covers the whole body too, not only the wait for headers', async () => {
    const { url } = await startServer((req, res) => {
      res.writeHead(200);
      res.write('first part');
    });
    const client = createHttpClient({ allowLocalHttp: true });

    const err = await client.request(GET(url, { timeoutMs: 100 })).catch((e) => e);

    expect(err).toBeInstanceOf(HttpTimeoutError);
  });

  it('aborting the node signal stops the request with the signal reason', async () => {
    const { url } = await startServer(() => {});
    const client = createHttpClient({ allowLocalHttp: true });
    const controller = new AbortController();

    const pending = client.request(GET(url, { timeoutMs: 5000, signal: controller.signal })).catch((e) => e);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const reason = new NodeTimeoutError(60000);
    controller.abort(reason);

    expect(await pending).toBe(reason);
  });

  it('a refused connection is a plain, retryable error', async () => {
    const { port } = await startServer(() => {});
    await new Promise((resolve) => {
      const server = servers.pop();
      server.close(() => resolve());
    });
    const client = createHttpClient({ allowLocalHttp: true });

    const err = await client.request(GET(`http://127.0.0.1:${port}/`)).catch((e) => e);

    expect(err.code).toBe('ECONNREFUSED');
    expect(err).not.toBeInstanceOf(PermanentNodeError);
  });
});

describe('httpClient: response size', () => {
  it('a body over 256 KB without content-length is a PermanentNodeError', async () => {
    expect(MAX_RESPONSE_BYTES).toBe(256 * 1024);
    const { url } = await startServer((req, res) => {
      res.write('x'.repeat(MAX_RESPONSE_BYTES));
      res.end('x');
    });
    const client = createHttpClient({ allowLocalHttp: true });

    const err = await client.request(GET(url)).catch((e) => e);

    expect(err).toBeInstanceOf(PermanentNodeError);
    expect(err.message).toBe('response body too large (max 262144 bytes)');
  });

  it('a body of exactly 256 KB is fine', async () => {
    const { url } = await startServer((req, res) => res.end('x'.repeat(MAX_RESPONSE_BYTES)));
    const client = createHttpClient({ allowLocalHttp: true });

    expect((await client.request(GET(url))).text).toHaveLength(MAX_RESPONSE_BYTES);
  });

  it('a content-length over 256 KB fails before the body is read', async () => {
    const { url } = await startServer((req, res) => {
      res.writeHead(200, { 'content-length': MAX_RESPONSE_BYTES + 1 });
      res.write('only a little');
    });
    const client = createHttpClient({ allowLocalHttp: true });

    const err = await client.request(GET(url)).catch((e) => e);

    expect(err).toBeInstanceOf(PermanentNodeError);
    expect(err.message).toBe('response body too large (max 262144 bytes)');
  });
});
