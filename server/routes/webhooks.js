import express, { Router } from 'express';
import { finished } from 'node:stream/promises';
import { checkWebhook } from '../services/webhookService.js';
import { startRun } from '../services/runService.js';
import { BadRequestError } from '../errors.js';

export const WEBHOOK_SECRET_HEADER = 'X-Webhook-Secret';
const BODY_MESSAGE = 'request body must be a JSON object (Content-Type: application/json)';

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function drainRequest(req) {
  req.resume();
  try {
    await finished(req);
  } catch {
    return;
  }
}

export function createWebhooksRouter({ queue, jsonLimit }) {
  const router = Router();

  async function checkRequest(req, res, next) {
    try {
      await checkWebhook(req.params.workflowId, req.get(WEBHOOK_SECRET_HEADER));
    } catch (err) {
      await drainRequest(req);
      throw err;
    }
    next();
  }

  const parseJson = express.json({
    limit: jsonLimit,
    verify(req, res, buf) {
      req.webhookBodyBytes = buf.length;
    },
  });

  router.post('/:workflowId', checkRequest, parseJson, async (req, res) => {
    const bytes = req.webhookBodyBytes ?? 0;
    if (bytes === 0 || !isPlainObject(req.body)) throw new BadRequestError(BODY_MESSAGE);

    const { run } = await startRun(req.params.workflowId, req.body, { queue, trigger: 'webhook' });
    const runId = String(run._id);
    res.status(202).location(`/api/runs/${runId}`).json({ runId, status: run.status });
  });

  return router;
}
