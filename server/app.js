import express from 'express';
import { createWorkflowsRouter } from './routes/workflows.js';
import { runsRouter } from './routes/runs.js';
import { notFoundHandler, errorHandler } from './middleware/errorHandler.js';

export function createApp({ queue } = {}) {
  if (!queue) throw new TypeError('createApp needs a queue');
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/workflows', createWorkflowsRouter({ queue }));
  app.use('/api/runs', runsRouter);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
