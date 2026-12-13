import { readPath } from '../readPath.js';
import { PermanentNodeError } from '../nodeErrors.js';

export const DEFAULT_TIMEOUT_MS = 10_000;
export const MAX_TIMEOUT_MS = 30_000;
const METHODS = ['GET', 'POST'];
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const BAD_HEADER_VALUE = /[\r\n\0]/;
const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection']);

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDotPath(path) {
  return typeof path === 'string' && path.split('.').every((part) => part.length > 0);
}

function checkUrl(url) {
  if (typeof url !== 'string') return ['"url" must be a string'];
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return ['"url" is not a valid URL'];
  }
  const errors = [];
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    errors.push('"url" must start with http:// or https://');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    errors.push('"url" must not contain a username or password (use a header)');
  }
  return errors;
}

function checkQuery(query) {
  if (!isPlainObject(query)) return ['"query" must be an object'];
  if (Object.keys(query).length === 0) return ['"query" must have at least one parameter'];
  const errors = [];
  for (const [param, path] of Object.entries(query)) {
    if (!isDotPath(path)) errors.push(`query "${param}": path must be a non-empty dot path`);
  }
  return errors;
}

function checkHeaders(headers) {
  if (!isPlainObject(headers)) return ['"headers" must be an object'];
  const errors = [];
  const seen = new Map();
  for (const [name, value] of Object.entries(headers)) {
    const shown = JSON.stringify(name);
    if (!HEADER_NAME.test(name)) {
      errors.push(`header ${shown}: not a valid header name`);
    } else {
      const lower = name.toLowerCase();
      if (FORBIDDEN_HEADERS.has(lower)) errors.push(`header ${shown}: may not be set`);
      if (seen.has(lower)) errors.push(`headers ${JSON.stringify(seen.get(lower))} and ${shown} differ only in case`);
      else seen.set(lower, name);
    }
    if (typeof value !== 'string' || BAD_HEADER_VALUE.test(value)) {
      errors.push(`header ${shown}: value must be a string without line breaks`);
    }
  }
  return errors;
}

function checkConfig(config) {
  if (!isPlainObject(config)) return ['config must be an object'];

  const errors = [];
  const { method, url, query, headers, timeoutMs } = config;
  if (!METHODS.includes(method)) errors.push('"method" must be "GET" or "POST"');
  errors.push(...checkUrl(url));
  if (query !== undefined) errors.push(...checkQuery(query));
  if (headers !== undefined) errors.push(...checkHeaders(headers));
  if (timeoutMs !== undefined && !(Number.isInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= MAX_TIMEOUT_MS)) {
    errors.push(`"timeoutMs" must be a whole number from 1 to ${MAX_TIMEOUT_MS}`);
  }
  return errors;
}

function buildUrl(config, input) {
  const url = new URL(config.url);
  const problems = [];
  for (const [param, path] of Object.entries(config.query ?? {})) {
    const result = readPath(input, path);
    if (!result.found) {
      problems.push(`query "${param}": no value at "${path}" in input`);
    } else if (!['string', 'number', 'boolean'].includes(typeof result.value)) {
      problems.push(`query "${param}": value at "${path}" must be a string, number or boolean`);
    } else {
      url.searchParams.set(param, String(result.value));
    }
  }
  if (problems.length > 0) throw new PermanentNodeError(`HTTP Request: ${problems.join('; ')}`);
  return url;
}

function hasHeader(headers, lowerName) {
  return Object.keys(headers).some((name) => name.toLowerCase() === lowerName);
}

function checkStatus(status, label) {
  if (status >= 200 && status < 300) return;
  const message = `HTTP Request: ${label} returned ${status}`;
  if (status >= 300 && status < 400) throw new PermanentNodeError(`${message} (redirects are not followed)`);
  if (status === 408 || status === 429 || status >= 500) throw new Error(message);
  throw new PermanentNodeError(message);
}

function isJsonType(contentType) {
  if (typeof contentType !== 'string') return false;
  const type = contentType.split(';')[0].trim().toLowerCase();
  return type === 'application/json' || type.endsWith('+json');
}

function readBody({ text, contentType }, label) {
  if (!text) return null;
  if (!isJsonType(contentType)) return text;
  try {
    return JSON.parse(text);
  } catch {
    throw new PermanentNodeError(`HTTP Request: ${label} returned invalid JSON`);
  }
}

export const httpRequest = Object.freeze({
  validateConfig: checkConfig,

  async execute(input, config, context) {
    const configErrors = checkConfig(config);
    if (configErrors.length > 0) {
      throw new PermanentNodeError(`HTTP Request: invalid config: ${configErrors.join('; ')}`);
    }
    if (typeof context.http?.request !== 'function') {
      throw new PermanentNodeError('HTTP Request: no HTTP service configured');
    }

    const url = buildUrl(config, input);
    const headers = { ...config.headers };
    let body;
    if (config.method === 'POST') {
      body = JSON.stringify(input);
      if (!hasHeader(headers, 'content-type')) headers['Content-Type'] = 'application/json';
      if (!hasHeader(headers, 'idempotency-key') && typeof context.idempotencyKey === 'string') {
        headers['Idempotency-Key'] = context.idempotencyKey;
      }
    }

    const label = `${config.method} ${url.host}${url.pathname}`;
    const response = await context.http.request({
      method: config.method,
      url: url.href,
      headers,
      body,
      timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      signal: context.signal,
    });
    checkStatus(response.status, label);
    return { status: response.status, body: readBody(response, label) };
  },
});
