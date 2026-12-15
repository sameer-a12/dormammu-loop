import { createHash, timingSafeEqual } from 'node:crypto';
import { Workflow } from '../models/workflow.js';
import { NotFoundError, UnauthorizedError, isObjectIdHex } from '../errors.js';

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest();

export function secretMatches(sent, stored) {
  if (typeof sent !== 'string' || typeof stored !== 'string') return false;
  return timingSafeEqual(sha256(sent), sha256(stored));
}

export async function checkWebhook(workflowId, sentSecret) {
  if (!isObjectIdHex(workflowId)) throw new NotFoundError('webhook not found');
  const workflow = await Workflow.findById(workflowId).select({ nodes: 1 }).lean();
  const hook = workflow?.nodes?.find((node) => node.type === 'webhook');
  if (!hook) throw new NotFoundError('webhook not found');

  if (!secretMatches(sentSecret, hook.config?.secret)) {
    throw new UnauthorizedError('missing or invalid webhook secret');
  }
}
