import { Router } from 'express';
import { getRun } from '../services/runService.js';
import { toApi } from '../toApi.js';

export const runsRouter = Router();

runsRouter.get('/:runId', async (req, res) => {
  const { run, nodeRuns } = await getRun(req.params.runId);
  res.json({ run: toApi(run), nodeRuns: nodeRuns.map(toApi) });
});
