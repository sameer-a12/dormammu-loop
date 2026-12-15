import { Workflow } from '../models/workflow.js';
import { ServiceUnavailableError } from '../errors.js';
import { hideCredentials } from '../db.js';
import { TICK_JOB_NAME, TICK_JOB_OPTIONS, schedulerIdFor } from '../queue.js';

export class ScheduleSyncError extends Error {
  constructor(cause) {
    super(
      `could not sync cron schedules: ${cause?.name ?? 'Error'}: ${hideCredentials(cause?.message ?? String(cause))}`,
      { cause },
    );
    this.name = 'ScheduleSyncError';
  }
}

function cronNodeOf(workflow) {
  return workflow.nodes?.find((node) => node.type === 'cron');
}

export async function syncSchedule(triggerQueue, workflow) {
  const workflowId = String(workflow._id);
  const schedulerId = schedulerIdFor(workflowId);
  const cron = cronNodeOf(workflow);

  if (!cron) {
    const removed = await triggerQueue.removeJobScheduler(schedulerId);
    return removed ? 'removed' : 'none';
  }

  const pattern = cron.config.pattern.trim();
  const existing = await triggerQueue.getJobScheduler(schedulerId);
  if (existing?.pattern === pattern) return 'unchanged';

  await triggerQueue.upsertJobScheduler(
    schedulerId,
    { pattern },
    { name: TICK_JOB_NAME, data: { workflowId }, opts: TICK_JOB_OPTIONS },
  );
  return existing ? 'updated' : 'created';
}

export async function syncAllSchedules(triggerQueue) {
  const workflows = await Workflow.find({ 'nodes.type': 'cron' }).select({ nodes: 1 }).lean();
  const actions = [];
  const wanted = new Set();

  for (const workflow of workflows) {
    const schedulerId = schedulerIdFor(String(workflow._id));
    wanted.add(schedulerId);
    actions.push({ schedulerId, action: await syncSchedule(triggerQueue, workflow) });
  }

  for (const scheduler of await triggerQueue.getJobSchedulers()) {
    if (wanted.has(scheduler.key)) continue;
    await triggerQueue.removeJobScheduler(scheduler.key);
    actions.push({ schedulerId: scheduler.key, action: 'removed' });
  }

  return actions;
}

export async function syncAfterSave(triggerQueue, workflow) {
  try {
    return await syncSchedule(triggerQueue, workflow);
  } catch (err) {
    const id = String(workflow._id);
    throw new ServiceUnavailableError(
      `workflow ${id} was saved, but its schedule could not be updated: update it again with PUT /api/workflows/${id}, or restart the server`,
      { cause: err },
    );
  }
}
