import { Router } from 'express';
import {
  createWorkflow,
  updateWorkflow,
  getWorkflow,
  listWorkflows,
} from '../services/workflowService.js';
import { startRun, listRuns } from '../services/runService.js';
import { BadRequestError } from '../errors.js';
import { hideCredentials } from '../db.js';
import { toApi } from '../toApi.js';

export const workflowsRouter = Router();

workflowsRouter.post('/', async (req, res) => {
  const workflow = await createWorkflow(req.body);
  res.status(201).json(toApi(workflow));
});

workflowsRouter.get('/', async (req, res) => {
  const workflows = await listWorkflows();
  res.json(workflows.map(toApi));
});

workflowsRouter.get('/:id', async (req, res) => {
  const workflow = await getWorkflow(req.params.id);
  res.json(toApi(workflow));
});

workflowsRouter.put('/:id', async (req, res) => {
  const workflow = await updateWorkflow(req.params.id, req.body);
  res.json(toApi(workflow));
});

workflowsRouter.post('/:id/runs', async (req, res) => {
  const body = req.body;
  if (body !== undefined && (typeof body !== 'object' || body === null || Array.isArray(body))) {
    throw new BadRequestError('request body must be a JSON object');
  }

  const { run, done } = await startRun(req.params.id, body?.input);
  const runId = String(run._id);
  done.catch((err) => {
    console.error(`run ${runId}: ${hideCredentials(err?.message ?? String(err))}`);
  });

  res.status(202).location(`/api/runs/${runId}`).json({ runId, status: run.status });
});

workflowsRouter.get('/:id/runs', async (req, res) => {
  const runs = await listRuns(req.params.id);
  res.json(runs.map(toApi));
});
