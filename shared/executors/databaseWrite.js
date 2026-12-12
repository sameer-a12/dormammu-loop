import { readPath } from '../readPath.js';
import { checkJsonData } from '../jsonData.js';
import { PermanentNodeError } from '../nodeErrors.js';

export const MAX_RECORD_BYTES = 256 * 1024;
const TABLE_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkConfig(config) {
  if (!isPlainObject(config)) return ['config must be an object'];

  const errors = [];
  const { table, mapping } = config;
  if (typeof table !== 'string' || !TABLE_PATTERN.test(table)) {
    errors.push('"table" must be 1-64 characters, using only letters, digits, "_" and "-"');
  }
  if (mapping !== undefined) {
    if (!isPlainObject(mapping)) {
      errors.push('"mapping" must be an object');
    } else if (Object.keys(mapping).length === 0) {
      errors.push('"mapping" must have at least one field');
    } else {
      for (const [outKey, path] of Object.entries(mapping)) {
        const valid = typeof path === 'string' && path.split('.').every((part) => part.length > 0);
        if (!valid) errors.push(`mapping "${outKey}": path must be a non-empty dot path`);
      }
    }
  }
  return errors;
}

function buildData(input, mapping) {
  if (mapping === undefined) return input;
  const data = {};
  const missing = [];
  for (const [outKey, path] of Object.entries(mapping)) {
    const result = readPath(input, path);
    if (result.found) data[outKey] = result.value;
    else missing.push(path);
  }
  if (missing.length > 0) {
    throw new PermanentNodeError(`Database Write: missing path(s) in input: ${missing.join(', ')}`);
  }
  return data;
}

export const databaseWrite = Object.freeze({
  validateConfig: checkConfig,

  async execute(input, config, context) {
    const configErrors = checkConfig(config);
    if (configErrors.length > 0) {
      throw new PermanentNodeError(`Database Write: invalid config: ${configErrors.join('; ')}`);
    }
    if (typeof context.db?.writeRecord !== 'function') {
      throw new PermanentNodeError('Database Write: no database service configured');
    }

    const data = buildData(input, config.mapping);
    if (!isPlainObject(data)) {
      throw new PermanentNodeError('Database Write: data must be a plain object');
    }
    const problems = checkJsonData(data, { label: 'data', maxBytes: MAX_RECORD_BYTES });
    if (problems.length > 0) {
      throw new PermanentNodeError(`Database Write: ${problems.join('; ')}`);
    }

    await context.db.writeRecord({ runId: context.runId, nodeId: context.nodeId, table: config.table, data });
    return input;
  },
});
