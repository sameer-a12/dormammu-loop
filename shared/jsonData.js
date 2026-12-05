export const MAX_JSON_BYTES = 1024 * 1024;
// MongoDB allows 100 levels per document; our data is stored a few levels down
// (e.g. run.snapshot.nodes[i].config), so we keep a margin.
export const MAX_JSON_DEPTH = 90;

const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const NODE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

export function checkNodeId(id) {
  if (typeof id !== 'string' || !NODE_ID_PATTERN.test(id)) {
    return 'must be 1-64 characters, using only letters, digits, "_" and "-"';
  }
  if (RESERVED_KEYS.has(id)) return 'is a reserved word';
  return null;
}

function checkKey(key) {
  if (RESERVED_KEYS.has(key)) return 'is a reserved word';
  if (key.startsWith('$')) return 'must not start with "$"';
  if (key.includes('.')) return 'must not contain "."';
  return null;
}

function describe(value) {
  if (value === undefined) return 'undefined';
  if (typeof value === 'number') return String(value);
  if (typeof value !== 'object') return `a ${typeof value}`;
  const proto = Object.getPrototypeOf(value);
  const name = proto?.constructor?.name;
  return name ? `a ${name}` : 'an unknown object';
}

function isPlainObject(value) {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function walk(value, path, state) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;

  const { errors, ancestors } = state;
  const isArray = Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype;
  const isObject = !isArray && typeof value === 'object' && isPlainObject(value);
  if (!isArray && !isObject) {
    errors.push(`${path}: ${describe(value)} is not allowed`);
    return;
  }
  if (ancestors.has(value)) {
    errors.push(`${path}: circular reference is not allowed`);
    return;
  }
  if (ancestors.size >= state.maxDepth) {
    if (!state.tooDeep) errors.push(`${state.label}: nested too deeply (max depth ${state.maxDepth})`);
    state.tooDeep = true;
    return;
  }

  ancestors.add(value);
  if (isArray) {
    for (let i = 0; i < value.length; i += 1) walk(value[i], `${path}[${i}]`, state);
  } else {
    for (const key of Object.keys(value)) {
      const problem = checkKey(key);
      if (problem) errors.push(`${path}: key "${key}" ${problem}`);
      else walk(value[key], `${path}.${key}`, state);
    }
  }
  ancestors.delete(value);
}

export function checkJsonData(
  value,
  { label = 'value', maxBytes = MAX_JSON_BYTES, maxDepth = MAX_JSON_DEPTH } = {},
) {
  let text;
  try {
    text = JSON.stringify(value);
  } catch (err) {
    return [`${label}: must be plain JSON data (${err.message})`];
  }

  if (typeof text === 'string') {
    const bytes = new TextEncoder().encode(text).length;
    if (bytes > maxBytes) return [`${label}: too large (${bytes} bytes, max ${maxBytes})`];
  }

  const state = { label, errors: [], ancestors: new Set(), maxDepth, tooDeep: false };
  walk(value, label, state);
  return state.errors;
}
