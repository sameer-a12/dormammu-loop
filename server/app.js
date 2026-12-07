import express from 'express';
import { workflowsRouter } from './routes/workflows.js';
import { runsRouter } from './routes/runs.js';
import { notFoundHandler, errorHandler } from './middleware/errorHandler.js';

export function createApp() {
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/workflows', workflowsRouter);
  app.use('/api/runs', runsRouter);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
