import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { NodeRun } from '../server/models/nodeRun.js';
import { Record } from '../server/models/record.js';
import { createQueue, deadLetterQueueName, DLQ_JOB_NAME } from '../server/queue.js';
import { createWorkflow } from '../server/services/workflowService.js';
import { startRun } from '../server/services/runService.js';
import { createRecordService } from '../server/services/recordService.js';
import { createNodeWorker } from '../worker/nodeWorker.js';
import { useMemoryMongo } from './helpers/memoryMongo.js';
import { useRedis, REDIS_TEST, uniqueQueueName, removeQueue } from './helpers/redis.js';
import { waitForRun } from './helpers/runs.js';
import { countingEmail } from './helpers/fixtures.js';

useMemoryMongo();
useRedis();

const RUN_WAIT_MS = 8000;
const RETRY_TEST_MS = 10_000;

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const retryDemo = fixture('workflow-3-retry-demo.json');
const idempotency = fixture('workflow-8-idempotency.json');
const order = { orderId: 'A-1', email: 'buyer@example.com', amount: 42 };

function alwaysFailing(workflow) {
  return {
    ...workflow,
    nodes: workflow.nodes.map((node) =>
      node.id === 'flaky' ? { ...node, config: { failTimes: 99, retries: 1 } } : node,
    ),
  };
}

function servicesWith({ failAfterWrite = false, failAfterSend = false } = {}) {
  const records = createRecordService();
  const mailer = countingEmail();
  const writes = [];
  const db = {
    async writeRecord(args) {
      const result = await records.writeRecord(args);
      writes.push(`${args.runId}:${args.nodeId}`);
      if (failAfterWrite && writes.length === 1) throw new Error('connection lost after the write');
      return result;
    },
  };
  const email = {
    async send(args) {
      const result = await mailer.send(args);
      if (failAfterSend && mailer.sends.length === 1) throw new Error('connection lost after the send');
      return result;
    },
  };
  return { services: { db, email }, writes, sends: mailer.sends };
}

async function withWorker(services, body) {
  const name = uniqueQueueName('test-idempotency');
  const errors = [];
  const onError = (err) => errors.push(err);
  const queue = createQueue({ ...REDIS_TEST, name, onError });
  const deadLetters = createQueue({ ...REDIS_TEST, name: deadLetterQueueName(name), onError });
  const worker = createNodeWorker({
    queue,
    deadLetters,
    ...REDIS_TEST,
    concurrency: 1,
    services,
    onError,
    onFailed: () => {},
  });
  await worker.waitUntilReady();

  try {
    await body({ queue, deadLetters });
    expect(errors).toEqual([]);
  } finally {
    await worker.close();
    await removeQueue(queue);
    await removeQueue(deadLetters);
  }
}

async function runToEnd(workflow, queue) {
  const saved = await createWorkflow(workflow);
  const { run } = await startRun(String(saved._id), order, { queue });
  const finished = await waitForRun(run._id, { timeoutMs: RUN_WAIT_MS });
  const nodes = await NodeRun.find({ runId: run._id }).lean();
  return { runId: String(run._id), run: finished, node: (id) => nodes.find((n) => n.nodeId === id) };
}

describe('workflow 3: retry demo', () => {
  it('flaky fails twice, succeeds on attempt 3, one email is sent, and the DLQ stays empty', async () => {
    const { services, sends } = servicesWith();
    await withWorker(services, async ({ queue, deadLetters }) => {
      const { runId, run, node } = await runToEnd(retryDemo, queue);

      expect(run.status).toBe('success');
      expect(node('flaky')).toMatchObject({
        state: 'success',
        attempts: 3,
        lastError: { name: 'Error', message: 'Flaky: planned failure (attempt 2 of 2)' },
        error: null,
      });
      expect(node('notify')).toMatchObject({
        state: 'success',
        attempts: 1,
        output: { to: order.email, subject: 'Order processed after retries', messageId: expect.any(String) },
      });
      expect(sends).toEqual([
        {
          to: order.email,
          subject: 'Order processed after retries',
          text: JSON.stringify(order, null, 2),
          idempotencyKey: `${runId}:notify`,
        },
      ]);
      expect(await deadLetters.getJobs(['waiting'])).toEqual([]);
    });
  }, RETRY_TEST_MS);

  it('an always-failing flaky fails for good after its last attempt, notify is skipped, no email, one DLQ entry', async () => {
    const { services, sends } = servicesWith();
    await withWorker(services, async ({ queue, deadLetters }) => {
      const { runId, run, node } = await runToEnd(alwaysFailing(retryDemo), queue);

      expect(run.status).toBe('failed');
      const flaky = node('flaky');
      expect(flaky).toMatchObject({
        state: 'failed',
        attempts: 2,
        error: { name: 'Error', message: 'Flaky: planned failure (attempt 2 of 99)' },
      });
      expect(node('notify').state).toBe('skipped');
      expect(sends).toEqual([]);

      const entries = await deadLetters.getJobs(['waiting']);
      expect(entries).toHaveLength(1);
      expect(entries[0].name).toBe(DLQ_JOB_NAME);
      expect(entries[0].data).toEqual({
        runId,
        nodeId: 'flaky',
        nodeType: 'flaky',
        error: flaky.error,
        attempts: 2,
        failedAt: flaky.finishedAt.toISOString(),
      });
    });
  }, RETRY_TEST_MS);
});

describe('workflow 8: idempotency', () => {
  it("flaky's retry does not run saveOrder again: one write, one row, one email", async () => {
    const { services, writes, sends } = servicesWith();
    await withWorker(services, async ({ queue }) => {
      const { runId, run, node } = await runToEnd(idempotency, queue);

      expect(run.status).toBe('success');
      expect(node('flaky')).toMatchObject({ state: 'success', attempts: 2 });
      expect(node('saveOrder')).toMatchObject({ state: 'success', attempts: 1, output: order });
      expect(writes).toEqual([`${runId}:saveOrder`]);
      const rows = await Record.find({ runId }).lean();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ nodeId: 'saveOrder', table: 'orders', data: order });
      expect(sends).toHaveLength(1);
      expect(sends[0]).toMatchObject({ to: order.email, subject: 'Order saved', idempotencyKey: `${runId}:notify` });
    });
  }, RETRY_TEST_MS);

  it('saveOrder writes, then fails on attempt 1: it writes twice with the same key, and there is still one row', async () => {
    const { services, writes } = servicesWith({ failAfterWrite: true });
    await withWorker(services, async ({ queue }) => {
      const { runId, run, node } = await runToEnd(idempotency, queue);

      expect(run.status).toBe('success');
      expect(node('saveOrder')).toMatchObject({
        state: 'success',
        attempts: 2,
        lastError: { name: 'Error', message: 'connection lost after the write' },
      });
      const key = `${runId}:saveOrder`;
      expect(writes).toEqual([key, key]);
      const rows = await Record.find({ runId }).lean();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ nodeId: 'saveOrder', table: 'orders', data: order });
    });
  }, RETRY_TEST_MS);

  it('notify sends, then fails on attempt 1: the email is sent twice with the same key (at-least-once, never exactly-once)', async () => {
    const { services, sends } = servicesWith({ failAfterSend: true });
    await withWorker(services, async ({ queue }) => {
      const { runId, run, node } = await runToEnd(idempotency, queue);

      expect(run.status).toBe('success');
      expect(node('notify')).toMatchObject({
        state: 'success',
        attempts: 2,
        lastError: { name: 'Error', message: 'connection lost after the send' },
      });
      const key = `${runId}:notify`;
      expect(sends.map((send) => [send.to, send.idempotencyKey])).toEqual([
        [order.email, key],
        [order.email, key],
      ]);
    });
  }, RETRY_TEST_MS);
});
