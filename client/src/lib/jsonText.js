import { checkJsonData } from '../../../shared/jsonData.js';

export function parseJsonObject(text, label) {
  let value;
  try {
    value = JSON.parse(text);
  } catch (err) {
    return { ok: false, errors: [`invalid JSON: ${err.message}`] };
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, errors: [`${label} must be a JSON object`] };
  }
  const errors = checkJsonData(value, { label });
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value };
}
