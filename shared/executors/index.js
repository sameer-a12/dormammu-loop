
import { transform } from './transform.js';
import { delay } from './delay.js';
import { conditional } from './conditional.js';
import { merge } from './merge.js';
import { flaky } from './flaky.js';

export const executors = Object.freeze({ transform, delay, conditional, merge, flaky });
