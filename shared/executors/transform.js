
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readPath(source, path) {
  let current = source;
  for (const key of path.split('.')) {
    if (typeof current !== 'object' || current === null || !Object.hasOwn(current, key)) {
      return { found: false };
    }
    current = current[key];
  }
  return { found: true, value: current };
}

function checkConfig(config) {
  const errors = [];
  if (!isPlainObject(config)) return ['config must be an object'];

  const { mapping, set } = config;
  if (mapping === undefined && set === undefined) {
    errors.push('config needs "mapping" and/or "set"');
  }
  if (mapping !== undefined) {
    if (!isPlainObject(mapping)) {
      errors.push('"mapping" must be an object');
    } else {
      for (const [outKey, path] of Object.entries(mapping)) {
        const valid = typeof path === 'string' && path.split('.').every((part) => part.length > 0);
        if (!valid) errors.push(`mapping "${outKey}": path must be a non-empty dot path`);
      }
    }
  }
  if (set !== undefined && !isPlainObject(set)) {
    errors.push('"set" must be an object');
  }
  if (isPlainObject(mapping) && isPlainObject(set)) {
    for (const key of Object.keys(set)) {
      if (Object.hasOwn(mapping, key)) errors.push(`key "${key}" is in both "mapping" and "set"`);
    }
  }
  return errors;
}

export const transform = Object.freeze({
  execute(input, config) {
    const configErrors = checkConfig(config);
    if (configErrors.length > 0) {
      throw new Error(`Transform: invalid config: ${configErrors.join('; ')}`);
    }

    const output = {};
    const missing = [];
    for (const [outKey, path] of Object.entries(config.mapping ?? {})) {
      const result = readPath(input, path);
      if (result.found) output[outKey] = result.value;
      else missing.push(path);
    }
    if (missing.length > 0) {
      throw new Error(`Transform: missing path(s) in input: ${missing.join(', ')}`);
    }

    for (const [key, value] of Object.entries(config.set ?? {})) {
      output[key] = value;
    }
    return output;
  },
});
