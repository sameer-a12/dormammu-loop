import { CronExpressionParser } from 'cron-parser';
import { checkJsonData } from '../jsonData.js';

export const CRON_FIELDS = 5;

const NAMES = /jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|sun|mon|tue|wed|thu|fri|sat/gi;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function usesHash(field) {
  return /h/i.test(field.replace(NAMES, ''));
}

function checkPattern(pattern) {
  if (pattern === undefined || pattern === null) return ['config.pattern is required'];
  if (typeof pattern !== 'string') return ['config.pattern must be a string'];

  const trimmed = pattern.trim();
  const fields = trimmed === '' ? [] : trimmed.split(/\s+/);
  if (fields.length !== CRON_FIELDS) {
    return [
      `config.pattern must have exactly ${CRON_FIELDS} fields (minute hour day-of-month month day-of-week), got ${fields.length}`,
    ];
  }
  if (fields.some(usesHash)) {
    return ['config.pattern must not use hashed values ("H"), because they change on every tick'];
  }
  try {
    CronExpressionParser.parse(trimmed);
  } catch (err) {
    return [`config.pattern is not a valid cron pattern: ${err.message}`];
  }
  return [];
}

function checkPayload(payload) {
  if (payload === undefined) return [];
  if (!isPlainObject(payload)) return ['config.payload must be an object'];
  return checkJsonData(payload, { label: 'config.payload' });
}

function checkConfig(config) {
  if (!isPlainObject(config)) return ['config must be an object with a "pattern"'];
  return [...checkPattern(config.pattern), ...checkPayload(config.payload)];
}

export const cron = Object.freeze({
  validateConfig: checkConfig,

  start(payload) {
    return payload ?? {};
  },
});
