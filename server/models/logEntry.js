import mongoose from 'mongoose';
import { hideCredentials } from '../db.js';

const { Schema } = mongoose;

export const MAX_LOGS = 100;
export const MAX_LOG_MESSAGE = 500;
export const LOG_LEVELS = Object.freeze(['info', 'warn', 'error']);

export const logEntrySchema = new Schema(
  {
    at: { type: Date, required: true },
    level: { type: String, enum: LOG_LEVELS, required: true },
    message: { type: String, required: true, maxlength: MAX_LOG_MESSAGE },
    preview: { type: String, maxlength: MAX_LOG_MESSAGE },
  },
  { _id: false },
);

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function cut(text, max) {
  if (text.length <= max) return text;
  let end = max - 1;
  if (isHighSurrogate(text.charCodeAt(end - 1))) end -= 1;
  return `${text.slice(0, end)}…`;
}

export function logEntry(level, message, { at = new Date(), output } = {}) {
  const entry = { at, level, message: cut(String(message), MAX_LOG_MESSAGE) };
  const json = output === undefined ? undefined : JSON.stringify(output);
  if (json !== undefined) entry.preview = cut(json, MAX_LOG_MESSAGE);
  return entry;
}

export function errorText(err) {
  return `${err?.name ?? 'Error'}: ${hideCredentials(err?.message ?? String(err))}`;
}

export function pushLog(update, ...entries) {
  if (update.$push?.logs !== undefined || update.$inc?.logCount !== undefined) {
    throw new TypeError('pushLog: the update already writes logs or logCount');
  }
  return {
    ...update,
    $push: { ...update.$push, logs: { $each: entries, $slice: -MAX_LOGS } },
    $inc: { ...update.$inc, logCount: entries.length },
  };
}
