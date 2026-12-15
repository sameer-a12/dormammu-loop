import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { Workflow } from '../server/models/workflow.js';
import {
  createQueue,
  jobOptions,
  BACKOFF,
  TRIGGER_QUEUE_NAME,
  TICK_JOB_NAME,
  TICK_JOB_OPTIONS,
  schedulerIdFor,
} from '../server/queue.js';
import { syncSchedule, syncAllSchedules, syncAfterSave, ScheduleSyncError } from '../server/services/scheduleService.js';
import { ServiceUnavailableError } from '../server/errors.js';
import { useMemoryMongo } from './helpers/memoryMongo.js';
import { useRedis, REDIS_TEST, uniqueQueueName, removeQueue } from './helpers/redis.js';

useMemoryMongo();
const redis = useRedis();
let triggerQueue = null;

beforeAll(() => {
  if (redis.client) triggerQueue = createQueue({ ...REDIS_TEST, name: uniqueQueueName('test-schedules') });
});

afterEach(async () => {
  if (!triggerQueue) return;
  for (const scheduler of await triggerQueue.getJobSchedulers()) {
    await triggerQueue.removeJobScheduler(scheduler.key);
  }
});

afterAll(async () => {
  if (triggerQueue) await removeQueue(triggerQueue);
});

const SECRET = 'schedule-test-secret-0001';

function saveWorkflow(trigger, name = 'Schedule test') {
  return Workflow.create({
    name,
    nodes: [trigger, { id: 'shape', type: 'transform', config: { mapping: { at: 'scheduledAt' } } }],
    edges: [{ source: trigger.id, target: 'shape' }],
  });
}

const cron = (pattern) => ({ id: 'tick', type: 'cron', config: { pattern } });
const manual = () => ({ id: 'tick', type: 'manual' });
const webhook = () => ({ id: 'tick', type: 'webhook', config: { secret: SECRET } });
const schedulerOf = (workflow) => triggerQueue.getJobScheduler(schedulerIdFor(String(workflow._id)));

describe('trigger queue constants', () => {
  it('names, scheduler id and tick job options', () => {
    expect(TRIGGER_QUEUE_NAME).toBe('workflow-triggers');
    expect(TICK_JOB_NAME).toBe('cron-tick');
    expect(schedulerIdFor('66ab')).toBe('workflow-66ab');
    expect(TICK_JOB_OPTIONS).toEqual({ ...jobOptions, attempts: 3, backoff: BACKOFF });
    expect(Object.isFrozen(TICK_JOB_OPTIONS)).toBe(true);
  });
});

describe('syncSchedule', () => {
  it('a new cron workflow: "created", with the trimmed pattern, { workflowId } and the tick job options', async () => {
    const workflow = await saveWorkflow(cron('  */5 * * * *  '));
    const workflowId = String(workflow._id);

    expect(await syncSchedule(triggerQueue, workflow)).toBe('created');

    const scheduler = await schedulerOf(workflow);
    expect(scheduler).toMatchObject({ key: `workflow-${workflowId}`, name: TICK_JOB_NAME, pattern: '*/5 * * * *' });
    expect(scheduler.template.data).toEqual({ workflowId });
    expect(scheduler.template.opts).toMatchObject({
      attempts: 3,
      backoff: BACKOFF,
      removeOnComplete: { count: 1000 },
      removeOnFail: { count: 5000 },
    });

    const job = await triggerQueue.getJob(`repeat:workflow-${workflowId}:${scheduler.next}`);
    expect(job.name).toBe(TICK_JOB_NAME);
    expect(job.data).toEqual({ workflowId });
    expect(job.opts).toMatchObject({ attempts: 3, backoff: BACKOFF });
    expect(await job.getState()).toBe('delayed');
    expect(scheduler.next).toBeGreaterThan(Date.now());
  });

  it.each(['*/5 * * * *', '   */5 * * * *\t'])(
    'the same pattern again ("%s"): "unchanged", the next tick job stays the same',
    async (again) => {
      const workflow = await saveWorkflow(cron('*/5 * * * *'));
      await syncSchedule(triggerQueue, workflow);
      const before = await schedulerOf(workflow);

      workflow.nodes[0].config = { pattern: again };
      expect(await syncSchedule(triggerQueue, workflow)).toBe('unchanged');

      const after = await schedulerOf(workflow);
      expect(after.next).toBe(before.next);
      expect(await triggerQueue.getJob(`repeat:${before.key}:${before.next}`)).toBeDefined();
    },
  );

  it('a new pattern: "updated", the stored pattern changes and one tick job remains', async () => {
    const workflow = await saveWorkflow(cron('*/5 * * * *'));
    await syncSchedule(triggerQueue, workflow);

    workflow.nodes[0].config = { pattern: '0 9 * * 1' };
    expect(await syncSchedule(triggerQueue, workflow)).toBe('updated');

    expect((await schedulerOf(workflow)).pattern).toBe('0 9 * * 1');
    const delayed = await triggerQueue.getDelayed();
    expect(delayed.filter((job) => job.data.workflowId === String(workflow._id))).toHaveLength(1);
  });

  it.each([
    ['manual', manual],
    ['webhook', webhook],
  ])('a %s workflow: "removed" if a scheduler existed, then "none"', async (label, trigger) => {
    const workflow = await saveWorkflow(cron('*/5 * * * *'));
    await syncSchedule(triggerQueue, workflow);

    workflow.nodes[0] = trigger();
    expect(await syncSchedule(triggerQueue, workflow)).toBe('removed');
    expect(await schedulerOf(workflow)).toBeUndefined();
    expect(await triggerQueue.getDelayedCount()).toBe(0);

    expect(await syncSchedule(triggerQueue, workflow)).toBe('none');
  });

  it('promote moves the scheduler\'s tick job to waiting; the scheduler keeps pointing at it', async () => {
    const workflow = await saveWorkflow(cron('0 9 * * 1'));
    await syncSchedule(triggerQueue, workflow);
    const scheduler = await schedulerOf(workflow);
    const job = await triggerQueue.getJob(`repeat:${scheduler.key}:${scheduler.next}`);

    await job.promote();

    expect(await job.getState()).toBe('waiting');
    expect((await schedulerOf(workflow)).next).toBe(scheduler.next);
  });
});

describe('syncAllSchedules', () => {
  it('creates the cron workflows\' schedulers and removes every other scheduler; a second pass changes nothing', async () => {
    const first = await saveWorkflow(cron('*/5 * * * *'), 'First');
    const second = await saveWorkflow(cron('0 9 * * 1'), 'Second');
    const plain = await saveWorkflow(manual(), 'Plain');
    const orphanId = schedulerIdFor(String(new mongoose.Types.ObjectId()));
    await triggerQueue.upsertJobScheduler(orphanId, { pattern: '* * * * *' }, { name: TICK_JOB_NAME });
    await triggerQueue.upsertJobScheduler(
      schedulerIdFor(String(plain._id)),
      { pattern: '* * * * *' },
      { name: TICK_JOB_NAME },
    );

    const actions = await syncAllSchedules(triggerQueue);

    const byId = (list) => [...list].sort((a, b) => a.schedulerId.localeCompare(b.schedulerId));
    expect(byId(actions)).toEqual(
      byId([
        { schedulerId: schedulerIdFor(String(first._id)), action: 'created' },
        { schedulerId: schedulerIdFor(String(second._id)), action: 'created' },
        { schedulerId: orphanId, action: 'removed' },
        { schedulerId: schedulerIdFor(String(plain._id)), action: 'removed' },
      ]),
    );
    const keys = (await triggerQueue.getJobSchedulers()).map((s) => s.key).sort();
    expect(keys).toEqual([schedulerIdFor(String(first._id)), schedulerIdFor(String(second._id))].sort());

    const again = await syncAllSchedules(triggerQueue);
    expect(again.map((a) => a.action)).toEqual(['unchanged', 'unchanged']);
  });

  it('no cron workflows and no schedulers: nothing to do', async () => {
    await saveWorkflow(manual());
    expect(await syncAllSchedules(triggerQueue)).toEqual([]);
  });
});

describe('errors', () => {
  it('syncAfterSave turns any sync error into a 503 error that names the workflow and the PUT to retry', async () => {
    const workflow = await saveWorkflow(cron('*/5 * * * *'));
    const id = String(workflow._id);
    const cause = new Error('Redis is down');
    const broken = { getJobScheduler: async () => Promise.reject(cause) };

    const err = await syncAfterSave(broken, workflow).catch((e) => e);

    expect(err).toBeInstanceOf(ServiceUnavailableError);
    expect(err.message).toBe(
      `workflow ${id} was saved, but its schedule could not be updated: update it again with PUT /api/workflows/${id}, or restart the server`,
    );
    expect(err.cause).toBe(cause);
  });

  it('syncAfterSave returns the action when the sync works', async () => {
    const workflow = await saveWorkflow(cron('*/5 * * * *'));
    expect(await syncAfterSave(triggerQueue, workflow)).toBe('created');
  });

  it('ScheduleSyncError says what failed and hides credentials', () => {
    const err = new ScheduleSyncError(new Error('connect to redis://u:secret@x failed'));
    expect(err.name).toBe('ScheduleSyncError');
    expect(err.message).toBe('could not sync cron schedules: Error: connect to redis://***@x failed');
    expect(err.cause.message).toContain('secret');
  });
});
