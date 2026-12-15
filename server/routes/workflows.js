import { Router } from 'express';
import {
  createWorkflow,
  updateWorkflow,
  getWorkflow,
  listWorkflows,
} from '../services/workflowService.js';
import { startRun, listRuns } from '../services/runService.js';
import { syncAfterSave } from '../services/scheduleService.js';
import { BadRequestError } from '../errors.js';
import { toApi } from '../toApi.js';

export function createWorkflowsRouter({ queue, triggerQueue }) {
  const router = Router();

  router.post('/', async (req, res) => {
    const workflow = await createWorkflow(req.body);
    await syncAfterSave(triggerQueue, workflow);
    res.status(201).json(toApi(workflow));
  });

  router.get('/', async (req, res) => {
    const workflows = await listWorkflows();
    res.json(workflows.map(toApi));
  });

  router.get('/:id', async (req, res) => {
    const workflow = await getWorkflow(req.params.id);
    res.json(toApi(workflow));
  });

  router.put('/:id', async (req, res) => {
    const workflow = await updateWorkflow(req.params.id, req.body);
    await syncAfterSave(triggerQueue, workflow);
    res.json(toApi(workflow));
  });

  router.post('/:id/runs', async (req, res) => {
    const body = req.body;
    if (body !== undefined && (typeof body !== 'object' || body === null || Array.isArray(body))) {
      throw new BadRequestError('request body must be a JSON object');
    }

    const { run } = await startRun(req.params.id, body?.input, { queue });
    const runId = String(run._id);
    res.status(202).location(`/api/runs/${runId}`).json({ runId, status: run.status });
  });

  router.get('/:id/runs', async (req, res) => {
    const runs = await listRuns(req.params.id);
    res.json(runs.map(toApi));
  });

  return router;
}
