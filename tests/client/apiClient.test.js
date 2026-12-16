import { describe, it, expect } from 'vitest';
import {
  apiRequest,
  getWorkflow,
  createWorkflow,
  updateWorkflow,
  savedWorkflowIdFrom,
  webhookPath,
  WEBHOOK_SECRET_HEADER,
  startRun,
  getRuns,
  getRun,
  runEventsPath,
  ApiError,
} from '../../client/src/api.js';
import { syncAfterSave } from '../../server/services/scheduleService.js';
import { WEBHOOK_SECRET_HEADER as SERVER_WEBHOOK_SECRET_HEADER } from '../../server/routes/webhooks.js';

function fakeFetch(status, body, { json = true } = {}) {
  const calls = [];
  const fetchImpl = async (path, options) => {
    calls.push({ path, options });
    const text = json ? JSON.stringify(body) : body;
    return new Response(text, {
      status,
      headers: { 'Content-Type': json ? 'application/json' : 'text/html' },
    });
  };
  return { fetchImpl, calls };
}

describe('api client', () => {
  it('success: returns the parsed JSON; a body is sent as JSON', async () => {
    const { fetchImpl, calls } = fakeFetch(201, { id: 'w1' });
    const data = await apiRequest('/api/workflows', { method: 'POST', body: { name: 'x' } }, fetchImpl);

    expect(data).toEqual({ id: 'w1' });
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe('/api/workflows');
    expect(calls[0].options.method).toBe('POST');
    expect(calls[0].options.headers['Content-Type']).toBe('application/json');
    expect(calls[0].options.body).toBe('{"name":"x"}');
  });

  it('a 400 with details: ApiError with status, code, message and details', async () => {
    const { fetchImpl } = fakeFetch(400, {
      error: {
        code: 'BAD_REQUEST',
        message: 'invalid workflow',
        details: ['graph: contains a cycle: "A" -> "B" -> "C" -> "A"'],
      },
    });
    const err = await apiRequest('/api/workflows', { method: 'POST', body: {} }, fetchImpl).catch((e) => e);

    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({
      status: 400,
      code: 'BAD_REQUEST',
      message: 'invalid workflow',
      details: ['graph: contains a cycle: "A" -> "B" -> "C" -> "A"'],
    });
  });

  it('a 404: ApiError with no details', async () => {
    const { fetchImpl, calls } = fakeFetch(404, { error: { code: 'NOT_FOUND', message: 'workflow not found' } });
    const err = await getWorkflow('abc', fetchImpl).catch((e) => e);

    expect(calls[0].path).toBe('/api/workflows/abc');
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 404, code: 'NOT_FOUND', message: 'workflow not found', details: [] });
  });

  it('an error whose body is not JSON: ApiError with the status in the message', async () => {
    const { fetchImpl } = fakeFetch(502, '<html>Bad Gateway</html>', { json: false });
    const err = await apiRequest('/api/workflows', {}, fetchImpl).catch((e) => e);

    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 502, code: null, message: 'request failed with status 502', details: [] });
  });

  it('createWorkflow: POST /api/workflows with the body as JSON', async () => {
    const { fetchImpl, calls } = fakeFetch(201, { id: 'w1', name: 'x' });
    const saved = await createWorkflow({ name: 'x', nodes: [], edges: [] }, fetchImpl);

    expect(saved).toEqual({ id: 'w1', name: 'x' });
    expect(calls[0].path).toBe('/api/workflows');
    expect(calls[0].options.method).toBe('POST');
    expect(JSON.parse(calls[0].options.body)).toEqual({ name: 'x', nodes: [], edges: [] });
  });

  it('updateWorkflow: PUT /api/workflows/<id> with the id encoded', async () => {
    const { fetchImpl, calls } = fakeFetch(200, { id: 'a/b' });
    await updateWorkflow('a/b', { name: 'x', nodes: [], edges: [] }, fetchImpl);

    expect(calls[0].path).toBe('/api/workflows/a%2Fb');
    expect(calls[0].options.method).toBe('PUT');
  });

  it('a network failure: ApiError "server not reachable"', async () => {
    const fetchImpl = async () => {
      throw new TypeError('fetch failed');
    };
    const err = await apiRequest('/api/workflows', {}, fetchImpl).catch((e) => e);

    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: null, code: 'NETWORK_ERROR', message: 'server not reachable', details: ['fetch failed'] });
  });
});

describe('savedWorkflowIdFrom (a 503 after the workflow was saved)', () => {
  const ID = '0123456789abcdef01234567';
  const brokenTriggerQueue = {
    removeJobScheduler: async () => {
      throw new Error('Redis is down');
    },
  };

  async function serverMessage() {
    const err = await syncAfterSave(brokenTriggerQueue, { _id: ID, nodes: [{ id: 'start', type: 'manual' }] }).catch((e) => e);
    return err.message;
  }

  it('reads the id from the server\'s real 503 message', async () => {
    const message = await serverMessage();
    const err = new ApiError(message, { status: 503, code: 'SERVICE_UNAVAILABLE' });
    expect(savedWorkflowIdFrom(err)).toBe(ID);
  });

  it('gives null for any other error', async () => {
    const message = await serverMessage();
    expect(savedWorkflowIdFrom(new ApiError(message, { status: 400, code: 'BAD_REQUEST' }))).toBeNull();
    expect(savedWorkflowIdFrom(new ApiError('could not queue the run, try again later', { status: 503, code: 'SERVICE_UNAVAILABLE' }))).toBeNull();
    expect(savedWorkflowIdFrom(new Error(message))).toBeNull();
    expect(savedWorkflowIdFrom(null)).toBeNull();
  });
});

describe('webhook URL', () => {
  it('webhookPath is the server route, with the id encoded', () => {
    expect(webhookPath('0123456789abcdef01234567')).toBe('/api/webhooks/0123456789abcdef01234567');
    expect(webhookPath('a/b')).toBe('/api/webhooks/a%2Fb');
  });

  it('the secret header name matches the server', () => {
    expect(WEBHOOK_SECRET_HEADER).toBe(SERVER_WEBHOOK_SECRET_HEADER);
  });
});

describe('run helpers', () => {
  it('startRun: POST /api/workflows/<id>/runs with { input }', async () => {
    const { fetchImpl, calls } = fakeFetch(202, { runId: 'r1', status: 'running' });
    const started = await startRun('w/1', { city: 'Delhi' }, fetchImpl);

    expect(started).toEqual({ runId: 'r1', status: 'running' });
    expect(calls[0].path).toBe('/api/workflows/w%2F1/runs');
    expect(calls[0].options.method).toBe('POST');
    expect(JSON.parse(calls[0].options.body)).toEqual({ input: { city: 'Delhi' } });
  });

  it('getRuns: GET /api/workflows/<id>/runs', async () => {
    const { fetchImpl, calls } = fakeFetch(200, [{ id: 'r1', status: 'success' }]);
    expect(await getRuns('w/1', fetchImpl)).toEqual([{ id: 'r1', status: 'success' }]);
    expect(calls[0].path).toBe('/api/workflows/w%2F1/runs');
    expect(calls[0].options.method).toBe('GET');
  });

  it('getRun: GET /api/runs/<runId>', async () => {
    const { fetchImpl, calls } = fakeFetch(200, { run: { id: 'r1' }, nodeRuns: [] });
    expect(await getRun('r/1', fetchImpl)).toEqual({ run: { id: 'r1' }, nodeRuns: [] });
    expect(calls[0].path).toBe('/api/runs/r%2F1');
  });

  it('runEventsPath: the stream route, with the id encoded', () => {
    expect(runEventsPath('0123456789abcdef01234567')).toBe('/api/runs/0123456789abcdef01234567/events');
    expect(runEventsPath('r/1')).toBe('/api/runs/r%2F1/events');
  });
});
