export class ApiError extends Error {
  constructor(message, { status = null, code = null, details = [] } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export async function apiRequest(path, { method = 'GET', body } = {}, fetchImpl = globalThis.fetch) {
  const options = { method, headers: { Accept: 'application/json' } };
  if (body !== undefined) {
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }

  let response;
  try {
    response = await fetchImpl(path, options);
  } catch (err) {
    throw new ApiError('server not reachable', { code: 'NETWORK_ERROR', details: [String(err?.message ?? err)] });
  }

  const data = await readJson(response);
  if (response.ok) return data;

  const error = data?.error;
  throw new ApiError(error?.message ?? `request failed with status ${response.status}`, {
    status: response.status,
    code: error?.code ?? null,
    details: Array.isArray(error?.details) ? error.details : [],
  });
}

export function getWorkflows(fetchImpl) {
  return apiRequest('/api/workflows', {}, fetchImpl);
}

export function getWorkflow(id, fetchImpl) {
  return apiRequest(`/api/workflows/${encodeURIComponent(id)}`, {}, fetchImpl);
}

export function createWorkflow(body, fetchImpl) {
  return apiRequest('/api/workflows', { method: 'POST', body }, fetchImpl);
}

export function updateWorkflow(id, body, fetchImpl) {
  return apiRequest(`/api/workflows/${encodeURIComponent(id)}`, { method: 'PUT', body }, fetchImpl);
}

export function startRun(workflowId, input, fetchImpl) {
  return apiRequest(`/api/workflows/${encodeURIComponent(workflowId)}/runs`, { method: 'POST', body: { input } }, fetchImpl);
}

export function getRuns(workflowId, fetchImpl) {
  return apiRequest(`/api/workflows/${encodeURIComponent(workflowId)}/runs`, {}, fetchImpl);
}

export function getRun(runId, fetchImpl) {
  return apiRequest(`/api/runs/${encodeURIComponent(runId)}`, {}, fetchImpl);
}

export function runEventsPath(runId) {
  return `/api/runs/${encodeURIComponent(runId)}/events`;
}

export const WEBHOOK_SECRET_HEADER = 'X-Webhook-Secret';

export function webhookPath(workflowId) {
  return `/api/webhooks/${encodeURIComponent(workflowId)}`;
}

const SAVED_BUT_NOT_SYNCED = /^workflow ([0-9a-f]{24}) was saved, /;

export function savedWorkflowIdFrom(err) {
  if (!(err instanceof ApiError) || err.code !== 'SERVICE_UNAVAILABLE') return null;
  return SAVED_BUT_NOT_SYNCED.exec(err.message)?.[1] ?? null;
}
