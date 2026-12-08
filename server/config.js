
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

function readWholeNumber(env, name, fallback, min, max, problems) {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!(value >= min && value <= max)) {
    problems.push(`${name} must be a whole number from ${min} to ${max}`);
  }
  return value;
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

  if (problems.length > 0) throw new ConfigError(problems);
  return Object.freeze({ port, mongodbUri, redisHost, redisPort, workerConcurrency });
}
