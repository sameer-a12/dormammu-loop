import { readPath } from '../readPath.js';
import { isEmailAddress } from '../emailAddress.js';
import { PermanentNodeError } from '../nodeErrors.js';

export const MAX_SUBJECT_LENGTH = 200;
export const MAX_BODY_BYTES = 256 * 1024;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDotPath(path) {
  return typeof path === 'string' && path.split('.').every((part) => part.length > 0);
}

function checkSubject(subject) {
  const errors = [];
  if (
    typeof subject !== 'string' ||
    subject.length < 1 ||
    subject.length > MAX_SUBJECT_LENGTH ||
    subject.trim() === ''
  ) {
    errors.push(`"subject" must be a string of 1-${MAX_SUBJECT_LENGTH} characters, not only spaces`);
  }
  if (typeof subject === 'string' && CONTROL_CHARS.test(subject)) {
    errors.push('"subject" must not contain line breaks or other control characters');
  }
  return errors;
}

function checkConfig(config) {
  if (!isPlainObject(config)) return ['config must be an object'];

  const errors = [];
  const { to, toPath, subject } = config;
  if (to === undefined && toPath === undefined) errors.push('config needs "to" or "toPath"');
  if (to !== undefined && toPath !== undefined) errors.push('"to" and "toPath" can\'t both be set');
  if (to !== undefined && !isEmailAddress(to)) errors.push('"to" must be one plain email address');
  if (toPath !== undefined && !isDotPath(toPath)) errors.push('"toPath" must be a non-empty dot path');
  errors.push(...checkSubject(subject));
  return errors;
}

function recipientOf(input, config) {
  if (config.to !== undefined) return config.to;
  const result = readPath(input, config.toPath);
  if (!result.found) {
    throw new PermanentNodeError(`Send Email: no value at "${config.toPath}" in input`);
  }
  if (!isEmailAddress(result.value)) {
    throw new PermanentNodeError(`Send Email: value at "${config.toPath}" is not one plain email address`);
  }
  return result.value;
}

export const sendEmail = Object.freeze({
  validateConfig: checkConfig,

  async execute(input, config, context) {
    const configErrors = checkConfig(config);
    if (configErrors.length > 0) {
      throw new PermanentNodeError(`Send Email: invalid config: ${configErrors.join('; ')}`);
    }
    if (typeof context.email?.send !== 'function') {
      throw new PermanentNodeError('Send Email: no email service configured');
    }

    const to = recipientOf(input, config);
    const text = JSON.stringify(input, null, 2) ?? 'null';
    if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) {
      throw new PermanentNodeError(`Send Email: body too large (max ${MAX_BODY_BYTES} bytes)`);
    }

    const result = await context.email.send({
      to,
      subject: config.subject,
      text,
      idempotencyKey: context.idempotencyKey,
      signal: context.signal,
    });
    return { to, subject: config.subject, messageId: result?.messageId ?? null };
  },
});
