export const MIN_SECRET_LENGTH = 16;
export const MAX_SECRET_LENGTH = 256;

const PRINTABLE_ASCII_NO_SPACE = /^[\x21-\x7E]+$/;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkConfig(config) {
  if (!isPlainObject(config)) return ['config must be an object with a "secret"'];

  const { secret } = config;
  if (secret === undefined || secret === null) return ['config.secret is required'];
  if (typeof secret !== 'string') return ['config.secret must be a string'];

  const problems = [];
  if (secret.length < MIN_SECRET_LENGTH || secret.length > MAX_SECRET_LENGTH) {
    problems.push(`config.secret must be ${MIN_SECRET_LENGTH} to ${MAX_SECRET_LENGTH} characters long`);
  }
  if (secret.length > 0 && !PRINTABLE_ASCII_NO_SPACE.test(secret)) {
    problems.push('config.secret must use printable ASCII characters only, with no spaces');
  }
  return problems;
}

export const webhook = Object.freeze({
  validateConfig: checkConfig,

  start(payload) {
    return payload ?? {};
  },
});
