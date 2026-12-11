import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { NodeRun } from '../server/models/nodeRun.js';
import { createQueue, deadLetterQueueName, DLQ_JOB_NAME } from '../server/queue.js';
import { createWorkflow } from '../server/services/workflowService.js';
import { startRun } from '../server/services/runService.js';
import { executors } from '../shared/executors/index.js';
import { createNodeWorker } from '../worker/nodeWorker.js';
import { useMemoryMongo } from './helpers/memoryMongo.js';
import { useRedis, REDIS_TEST, uniqueQueueName, removeQueue } from './helpers/redis.js';
import { waitForRun } from './helpers/runs.js';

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

function createSideEffects() {
  return { rows: new Map(), writes: [], sends: [] };
}

function registryWith(effects, { failAfterEffect = [] } = {}) {
  return {
    ...executors,
    transform: {
      ...executors.transform,
      execute(input, config, context) {
        const output = executors.transform.execute(input, config, context);
        const { nodeId, idempotencyKey, attempt } = context;
        if (nodeId === 'saveOrder') {
          effects.writes.push({ key: idempotencyKey, attempt });
          effects.rows.set(idempotencyKey, output);
        }
        if (nodeId === 'notify') {
          effects.sends.push({ key: idempotencyKey, attempt, to: output.to });
        }
        if (failAfterEffect.includes(nodeId) && attempt === 1) {
          throw new Error(`connection lost after the side effect of ${nodeId}`);
        }
        return output;
      },
    },
  };
}

async function withWorker(registry, body) {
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
    registry,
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
  it('flaky fails twice, succeeds on attempt 3, and the run succeeds with an empty DLQ', async () => {
    const effects = createSideEffects();
    await withWorker(registryWith(effects), async ({ queue, deadLetters }) => {
      const { runId, run, node } = await runToEnd(retryDemo, queue);

      expect(run.status).toBe('success');
      expect(node('flaky')).toMatchObject({
        state: 'success',
        attempts: 3,
        lastError: { name: 'Error', message: 'Flaky: planned failure (attempt 2 of 2)' },
        error: null,
      });
      expect(node('notify').state).toBe('success');
      expect(effects.sends).toEqual([{ key: `${runId}:notify`, attempt: 1, to: order.email }]);
      expect(await deadLetters.getJobs(['waiting'])).toEqual([]);
    });
  }, RETRY_TEST_MS);

  it('an always-failing flaky fails for good after its last attempt, notify is skipped, and one DLQ entry is filed', async () => {
    const effects = createSideEffects();
    await withWorker(registryWith(effects), async ({ queue, deadLetters }) => {
      const { runId, run, node } = await runToEnd(alwaysFailing(retryDemo), queue);

      expect(run.status).toBe('failed');
      const flaky = node('flaky');
      expect(flaky).toMatchObject({
        state: 'failed',
        attempts: 2,
        error: { name: 'Error', message: 'Flaky: planned failure (attempt 2 of 99)' },
      });
      expect(node('notify').state).toBe('skipped');
      expect(effects.sends).toEqual([]);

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
  it("flaky's retry does not run saveOrder again: one write, one row under runId:saveOrder", async () => {
    const effects = createSideEffects();
    await withWorker(registryWith(effects), async ({ queue }) => {
      const { runId, run, node } = await runToEnd(idempotency, queue);

      expect(run.status).toBe('success');
      expect(node('flaky')).toMatchObject({ state: 'success', attempts: 2 });
      expect(node('saveOrder')).toMatchObject({ state: 'success', attempts: 1 });
      expect(effects.writes).toEqual([{ key: `${runId}:saveOrder`, attempt: 1 }]);
      expect([...effects.rows.keys()]).toEqual([`${runId}:saveOrder`]);
      expect(effects.sends).toHaveLength(1);
    });
  }, RETRY_TEST_MS);

  it('saveOrder writes, then fails on attempt 1: it runs twice with the same key, and there is still one row', async () => {
    const effects = createSideEffects();
    await withWorker(registryWith(effects, { failAfterEffect: ['saveOrder'] }), async ({ queue }) => {
      const { runId, run, node } = await runToEnd(idempotency, queue);

      expect(run.status).toBe('success');
      expect(node('saveOrder')).toMatchObject({
        state: 'success',
        attempts: 2,
        lastError: { name: 'Error', message: 'connection lost after the side effect of saveOrder' },
      });
      const key = `${runId}:saveOrder`;
      expect(effects.writes).toEqual([
        { key, attempt: 1 },
        { key, attempt: 2 },
      ]);
      expect(effects.rows.size).toBe(1);
      expect(effects.rows.get(key)).toEqual({ ...order, saved: true });
    });
  }, RETRY_TEST_MS);

  it('notify sends, then fails on attempt 1: the email is sent twice with the same key (at-least-once, never exactly-once)', async () => {
    const effects = createSideEffects();
    await withWorker(registryWith(effects, { failAfterEffect: ['notify'] }), async ({ queue }) => {
      const { runId, run, node } = await runToEnd(idempotency, queue);

      expect(run.status).toBe('success');
      expect(node('notify')).toMatchObject({ state: 'success', attempts: 2 });
      const key = `${runId}:notify`;
      expect(effects.sends).toEqual([
        { key, attempt: 1, to: order.email },
        { key, attempt: 2, to: order.email },
      ]);
    });
  }, RETRY_TEST_MS);
});
