import { isEmailAddress } from '../shared/emailAddress.js';

export class ConfigError extends Error {
  constructor(problems) {
    super(`Config error:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

const DEFAULT_PORT = 4000;
const DEFAULT_REDIS_HOST = '127.0.0.1';
const DEFAULT_REDIS_PORT = 6379;
const DEFAULT_WORKER_CONCURRENCY = 5;
const MAX_WORKER_CONCURRENCY = 100;
const URI_SCHEMES = ['mongodb://', 'mongodb+srv://'];
const DEFAULT_SMTP_HOST = 'smtp-relay.brevo.com';
const DEFAULT_SMTP_PORT = 587;
const SMTP_REQUIRED = ['SMTP_USER', 'SMTP_PASS', 'EMAIL_FROM'];
const BASIC_AUTH_VARS = ['BASIC_AUTH_USER', 'BASIC_AUTH_PASS'];

function readWholeNumber(env, name, fallback, min, max, problems) {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!(value >= min && value <= max)) {
    problems.push(`${name} must be a whole number from ${min} to ${max}`);
  }
  return value;
}

function readBoolean(env, name, problems) {
  const raw = env[name]?.trim().toLowerCase();
  if (!raw) return false;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  problems.push(`${name} must be "true" or "false"`);
  return false;
}

function readSmtp(env, problems) {
  const port = readWholeNumber(env, 'SMTP_PORT', DEFAULT_SMTP_PORT, 1, 65535, problems);
  const values = Object.fromEntries(SMTP_REQUIRED.map((name) => [name, env[name]?.trim() ?? '']));
  const missing = SMTP_REQUIRED.filter((name) => values[name] === '');
  if (missing.length === SMTP_REQUIRED.length) return null;
  if (missing.length > 0) {
    problems.push(`SMTP is partly configured, missing: ${missing.join(', ')}`);
    return null;
  }
  if (!isEmailAddress(values.EMAIL_FROM)) problems.push('EMAIL_FROM must be one plain email address');
  return Object.freeze({
    host: env.SMTP_HOST?.trim() || DEFAULT_SMTP_HOST,
    port,
    user: values.SMTP_USER,
    pass: values.SMTP_PASS,
    from: values.EMAIL_FROM,
  });
}

function readBasicAuth(env, problems) {
  const values = Object.fromEntries(BASIC_AUTH_VARS.map((name) => [name, env[name]?.trim() ?? '']));
  const missing = BASIC_AUTH_VARS.filter((name) => values[name] === '');
  if (missing.length === BASIC_AUTH_VARS.length) return null;
  if (missing.length > 0) {
    problems.push(`Basic Auth is partly configured, missing: ${missing.join(', ')}`);
    return null;
  }
  if (values.BASIC_AUTH_USER.includes(':')) {
    problems.push('BASIC_AUTH_USER must not contain ":"');
    return null;
  }
  return Object.freeze({ user: values.BASIC_AUTH_USER, pass: values.BASIC_AUTH_PASS });
}

export function loadConfig(env = process.env) {
  const problems = [];

  const port = readWholeNumber(env, 'PORT', DEFAULT_PORT, 1, 65535, problems);

  const mongodbUri = env.MONGODB_URI?.trim();
  if (!mongodbUri) {
    problems.push('MONGODB_URI is required');
  } else if (!URI_SCHEMES.some((scheme) => mongodbUri.startsWith(scheme))) {
    problems.push('MONGODB_URI must start with "mongodb://" or "mongodb+srv://"');
  }

  const redisHost = env.REDIS_HOST?.trim() || DEFAULT_REDIS_HOST;
  const redisPort = readWholeNumber(env, 'REDIS_PORT', DEFAULT_REDIS_PORT, 1, 65535, problems);
  const workerConcurrency = readWholeNumber(
    env,
    'WORKER_CONCURRENCY',
    DEFAULT_WORKER_CONCURRENCY,
    1,
    MAX_WORKER_CONCURRENCY,
    problems,
  );

  const allowLocalHttp = readBoolean(env, 'ALLOW_LOCAL_HTTP', problems);
  const smtp = readSmtp(env, problems);
  const basicAuth = readBasicAuth(env, problems);

  if (problems.length > 0) throw new ConfigError(problems);
  return Object.freeze({
    port,
    mongodbUri,
    redisHost,
    redisPort,
    workerConcurrency,
    allowLocalHttp,
    smtp,
    basicAuth,
  });
}
