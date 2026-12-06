
export class ConfigError extends Error {
  constructor(problems) {
    super(`Config error:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

const DEFAULT_PORT = 4000;
const URI_SCHEMES = ['mongodb://', 'mongodb+srv://'];

export function loadConfig(env = process.env) {
  const problems = [];

  let port = DEFAULT_PORT;
  const rawPort = env.PORT?.trim();
  if (rawPort) {
    port = /^\d+$/.test(rawPort) ? Number(rawPort) : NaN;
    if (!(port >= 1 && port <= 65535)) {
      problems.push('PORT must be a whole number from 1 to 65535');
    }
  }

  const mongodbUri = env.MONGODB_URI?.trim();
  if (!mongodbUri) {
    problems.push('MONGODB_URI is required');
  } else if (!URI_SCHEMES.some((scheme) => mongodbUri.startsWith(scheme))) {
    problems.push('MONGODB_URI must start with "mongodb://" or "mongodb+srv://"');
  }

  if (problems.length > 0) throw new ConfigError(problems);
  return Object.freeze({ port, mongodbUri });
}
