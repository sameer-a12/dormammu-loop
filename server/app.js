import express from 'express';
import { createWorkflowsRouter } from './routes/workflows.js';
import { createWebhooksRouter } from './routes/webhooks.js';
import { createRunsRouter, STREAM_POLL_MS } from './routes/runs.js';
import { createStreamSet, HEARTBEAT_MS } from './sse.js';
import { notFoundHandler, errorHandler } from './middleware/errorHandler.js';

export const JSON_LIMIT = '2mb';

export function createApp({
  queue,
  triggerQueue,
  streams = createStreamSet(),
  pollMs = STREAM_POLL_MS,
  heartbeatMs = HEARTBEAT_MS,
} = {}) {
  if (!queue) throw new TypeError('createApp needs a queue');
  if (!triggerQueue) throw new TypeError('createApp needs a trigger queue');
  const app = express();
  app.use('/api/webhooks', createWebhooksRouter({ queue, jsonLimit: JSON_LIMIT }));
  app.use(express.json({ limit: JSON_LIMIT }));
  app.use('/api/workflows', createWorkflowsRouter({ queue, triggerQueue }));
  app.use('/api/runs', createRunsRouter({ streams, pollMs, heartbeatMs }));
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
