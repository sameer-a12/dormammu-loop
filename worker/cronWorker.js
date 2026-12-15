import { Worker, UnrecoverableError } from 'bullmq';
import { Workflow } from '../server/models/workflow.js';
import { startRun } from '../server/services/runService.js';
import { BadRequestError, NotFoundError, isObjectIdHex } from '../server/errors.js';

const silentLogger = Object.freeze({ info() {}, warn() {}, error() {} });

async function loadCronNode(workflowId) {
  if (!isObjectIdHex(workflowId)) return null;
  const workflow = await Workflow.findById(workflowId).select({ nodes: 1 }).lean();
  return workflow?.nodes?.find((node) => node.type === 'cron') ?? null;
}

export function createTickHandler({ queue, logger = silentLogger } = {}) {
  if (!queue) throw new TypeError('createTickHandler needs a queue');

  return async (job) => {
    const workflowId = String(job.data?.workflowId);
    const cron = await loadCronNode(workflowId);
    if (!cron) {
      logger.warn(`cron tick for workflow ${workflowId}: not a cron workflow any more, ignored`);
      return { ignored: true };
    }

    const plannedAt = job.opts?.prevMillis;
    if (!Number.isFinite(plannedAt)) {
      throw new UnrecoverableError(`cron tick ${job.id}: no planned time (not a scheduler job)`);
    }
    const input = { scheduledAt: new Date(plannedAt).toISOString(), payload: cron.config?.payload ?? {} };

    let result;
    try {
      result = await startRun(workflowId, input, { queue, trigger: 'cron', triggerKey: job.id });
    } catch (err) {
      if (err instanceof BadRequestError || err instanceof NotFoundError) {
        throw new UnrecoverableError(`cron tick for workflow ${workflowId}: ${err.message}`);
      }
      throw err;
    }

    const runId = String(result.run._id);
    if (result.created) logger.info(`cron tick: run ${runId} started`, { runId });
    else logger.info(`cron tick: run ${runId} already started (same tick)`, { runId });
    return { runId, created: result.created };
  };
}

export function createCronWorker({ triggerQueueName, queue, host, port, logger, onError, onFailed }) {
  if (typeof onError !== 'function') throw new TypeError('createCronWorker needs an onError listener');
  if (typeof onFailed !== 'function') throw new TypeError('createCronWorker needs an onFailed listener');
  const handler = createTickHandler({ queue, logger });
  const worker = new Worker(triggerQueueName, handler, { connection: { host, port } });
  worker.on('error', onError);
  worker.on('failed', onFailed);
  return worker;
}
