import { readPath } from '../readPath.js';
import { PermanentNodeError } from '../nodeErrors.js';

const COMPARE = Object.freeze({
  eq: (a, b) => a === b,
  neq: (a, b) => a !== b,
  gt: (a, b) => a > b,
  gte: (a, b) => a >= b,
  lt: (a, b) => a < b,
  lte: (a, b) => a <= b,
});

const NUMBER_OPERATORS = new Set(['gt', 'gte', 'lt', 'lte']);

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function isSimpleValue(value) {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value);
}

function checkConfig(config) {
  if (!isPlainObject(config)) return ['config must be an object'];
  const errors = [];
  const { path, operator, value } = config;

  const pathOk = typeof path === 'string' && path.split('.').every((part) => part.length > 0);
  if (!pathOk) errors.push('"path" must be a non-empty dot path');

  if (!Object.hasOwn(COMPARE, operator)) {
    errors.push(`"operator" must be one of ${Object.keys(COMPARE).join(', ')}`);
  } else if (NUMBER_OPERATORS.has(operator)) {
    if (!isFiniteNumber(value)) errors.push(`"value" must be a finite number for "${operator}"`);
  } else if (!isSimpleValue(value)) {
    errors.push(`"value" must be a string, number, boolean or null for "${operator}"`);
  }
  return errors;
}

export const conditional = Object.freeze({
  branches: Object.freeze(['true', 'false']),
  validateConfig: checkConfig,

  execute(input, config) {
    const configErrors = checkConfig(config);
    if (configErrors.length > 0) {
      throw new Error(`Conditional: invalid config: ${configErrors.join('; ')}`);
    }

    const { path, operator, value } = config;
    const result = readPath(input, path);
    if (!result.found) {
      throw new PermanentNodeError(`Conditional: missing path in input: ${path}`);
    }
    if (NUMBER_OPERATORS.has(operator) && !isFiniteNumber(result.value)) {
      throw new PermanentNodeError(
        `Conditional: "${path}" must be a number for "${operator}" (got ${JSON.stringify(result.value)})`,
      );
    }

    const matched = COMPARE[operator](result.value, value);
    return { branch: matched ? 'true' : 'false', output: input };
  },
});
