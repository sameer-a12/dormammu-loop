
import { transform } from './transform.js';
import { delay } from './delay.js';
import { conditional } from './conditional.js';
import { merge } from './merge.js';
import { flaky } from './flaky.js';
import { databaseWrite } from './databaseWrite.js';
import { httpRequest } from './httpRequest.js';
import { sendEmail } from './sendEmail.js';

export const executors = Object.freeze({
  transform,
  delay,
  conditional,
  merge,
  flaky,
  databaseWrite,
  httpRequest,
  sendEmail,
});
