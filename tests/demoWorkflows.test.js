import { describe, it, expect, vi } from 'vitest';
import { runWorkflow } from '../shared/engine.js';
import { createHttpClient } from '../server/services/httpClient.js';
import { countingEmail, fakeDb, loadFixture as readFixture, useMockApi } from './helpers/fixtures.js';

const mock = useMockApi();
const loadFixture = (name) => readFixture(name, { mockUrl: mock.url });
const http = () => createHttpClient({ allowLocalHttp: true });

function states(result) {
  return Object.fromEntries(Object.entries(result.nodeRuns).map(([id, run]) => [id, run.state]));
}

describe('demo workflows (in memory)', () => {
  it('1. Linear Basics: every node runs in order, one DB row is written and one email is sent', async () => {
    const sleep = vi.fn(async () => {});
    const db = fakeDb();
    const email = countingEmail();
    const order = { orderId: 'A-100', email: 'asha@example.com', amount: 499 };
    const result = await runWorkflow(loadFixture('workflow-1-linear-basics.json'), {
      input: { orderId: 'A-100', customer: { email: 'asha@example.com' }, amount: 499 },
      context: { sleep, db, email },
      runId: 'run1',
    });

    expect(result.status).toBe('success');
    expect(Object.keys(result.nodeRuns)).toEqual(['start', 'shape', 'wait', 'saveOrder', 'notify']);
    expect(Object.values(states(result))).toEqual(Array(5).fill('success'));
    expect(sleep).toHaveBeenCalledWith(2000);

    expect(db.writes).toEqual(['run1:saveOrder']);
    expect([...db.rows.entries()]).toEqual([['run1:saveOrder', { table: 'orders', data: order }]]);
    expect(result.nodeRuns.saveOrder.output).toEqual(order);

    expect(email.sends).toEqual([
      {
        to: 'asha@example.com',
        subject: 'Order received',
        text: JSON.stringify(order, null, 2),
        idempotencyKey: 'run1:notify',
      },
    ]);
    expect(result.nodeRuns.notify.output).toEqual({
      to: 'asha@example.com',
      subject: 'Order received',
      messageId: expect.stringMatching(/^<.+>$/),
    });
  });

  it('2. Parallel Diamond: both supplier calls hit the mock, Merge combines them, one email with both prices', async () => {
    const email = countingEmail();
    const result = await runWorkflow(loadFixture('workflow-2-parallel-diamond.json'), {
      input: { product: 'keyboard' },
      context: { http: http(), email },
    });

    expect(result.status).toBe('success');
    expect(Object.values(states(result))).toEqual(Array(6).fill('success'));
    expect(result.nodeRuns.merge.output).toEqual({
      outputs: {
        fetchA: { status: 200, body: { supplier: 'supplierA', product: 'keyboard', price: 120 } },
        fetchB: { status: 200, body: { supplier: 'supplierB', product: 'keyboard', price: 110 } },
      },
      failed: [],
      skipped: [],
    });
    const summary = { product: 'keyboard', priceA: 120, priceB: 110 };
    expect(result.nodeRuns.summary.output).toEqual(summary);
    expect(email.sends).toHaveLength(1);
    expect(email.sends[0]).toMatchObject({ to: 'ops@example.com', subject: 'Price check' });
    expect(JSON.parse(email.sends[0].text)).toEqual(summary);
  });

  it('4. Branching: Dubai (38) is hot, so "alert" sends one email and "normalLog" is skipped', async () => {
    const email = countingEmail();
    const result = await runWorkflow(loadFixture('workflow-4-branching.json'), {
      input: { city: 'Dubai' },
      context: { http: http(), email },
    });

    expect(result.status).toBe('success');
    const weather = { status: 200, body: { city: 'Dubai', temperature: 38, unit: 'C' } };
    expect(result.nodeRuns.weather.output).toEqual(weather);
    expect(result.nodeRuns.isHot).toMatchObject({ state: 'success', branch: 'true' });
    expect(result.nodeRuns.alert.state).toBe('success');
    expect(result.nodeRuns.normalLog.state).toBe('skipped');
    expect(email.sends).toHaveLength(1);
    expect(email.sends[0]).toMatchObject({ to: 'ops@example.com', subject: 'Heat alert' });
    expect(JSON.parse(email.sends[0].text)).toEqual(weather);
  });

  it('4. Branching: London (18) is not hot, so "normalLog" runs, "alert" is skipped and no email is sent', async () => {
    const email = countingEmail();
    const result = await runWorkflow(loadFixture('workflow-4-branching.json'), {
      input: { city: 'London' },
      context: { http: http(), email },
    });

    expect(result.status).toBe('success');
    expect(result.nodeRuns.isHot).toMatchObject({ state: 'success', branch: 'false' });
    expect(result.nodeRuns.normalLog).toMatchObject({
      state: 'success',
      output: { city: 'London', temperature: 18, status: 'normal' },
    });
    expect(result.nodeRuns.alert.state).toBe('skipped');
    expect(email.sends).toEqual([]);
  });

  it('4. Branching: Paris is unknown to the mock, so "weather" fails at once with the 404 and everything after it is skipped', async () => {
    const email = countingEmail();
    const result = await runWorkflow(loadFixture('workflow-4-branching.json'), {
      input: { city: 'Paris' },
      context: { http: http(), email },
    });

    expect(result.status).toBe('failed');
    expect(result.nodeRuns.weather).toMatchObject({
      state: 'failed',
      error: {
        name: 'PermanentNodeError',
        message: `HTTP Request: GET ${new URL(mock.url).host}/weather returned 404`,
      },
    });
    expect(states(result)).toMatchObject({ isHot: 'skipped', alert: 'skipped', normalLog: 'skipped' });
    expect(email.sends).toEqual([]);
  });

  it('5. Failure Isolation: Flaky fails, the other branch succeeds, Merge keeps partial results, the run is failed', async () => {
    const email = countingEmail();
    const result = await runWorkflow(loadFixture('workflow-5-failure-isolation.json'), {
      input: { orderId: 'A-100' },
      context: { email },
    });

    expect(result.status).toBe('failed');
    expect(states(result)).toEqual({
      start: 'success',
      flaky: 'failed',
      clean: 'success',
      merge: 'success',
      notify: 'success',
    });
    expect(result.nodeRuns.flaky.error.message).toMatch(/planned failure/);
    expect(result.nodeRuns.merge.output).toEqual({
      outputs: { clean: { orderId: 'A-100', checked: true } },
      failed: ['flaky'],
      skipped: [],
    });
    expect(email.sends).toHaveLength(1);
    expect(email.sends[0]).toMatchObject({ to: 'ops@example.com', subject: 'Partial results' });
    expect(JSON.parse(email.sends[0].text)).toEqual(result.nodeRuns.merge.output);
    expect(result.nodeRuns.notify.output).toEqual({
      to: 'ops@example.com',
      subject: 'Partial results',
      messageId: expect.stringMatching(/^<.+>$/),
    });
  });

  it('6. Webhook Handler: a high priority event is passed through the webhook trigger and sends one email', async () => {
    const email = countingEmail();
    const payload = { title: 'Disk full on db-1', priority: 'high', host: 'db-1' };
    const result = await runWorkflow(loadFixture('workflow-6-webhook.json'), {
      input: payload,
      context: { email },
    });

    expect(result.status).toBe('success');
    expect(Object.values(states(result))).toEqual(Array(4).fill('success'));
    expect(result.nodeRuns.hook.output).toEqual(payload);
    const normalized = { title: 'Disk full on db-1', priority: 'high' };
    expect(result.nodeRuns.normalize.output).toEqual(normalized);
    expect(result.nodeRuns.isHigh).toMatchObject({ branch: 'true', output: normalized });
    expect(email.sends).toHaveLength(1);
    expect(email.sends[0]).toMatchObject({ to: 'ops@example.com', subject: 'High priority event' });
    expect(JSON.parse(email.sends[0].text)).toEqual(normalized);
  });

  it('6. Webhook Handler: a low priority event skips "alert", sends no email, and the run is a success', async () => {
    const email = countingEmail();
    const result = await runWorkflow(loadFixture('workflow-6-webhook.json'), {
      input: { title: 'Nightly backup done', priority: 'low' },
      context: { email },
    });

    expect(result.status).toBe('success');
    expect(states(result)).toEqual({ hook: 'success', normalize: 'success', isHigh: 'success', alert: 'skipped' });
    expect(result.nodeRuns.isHigh.branch).toBe('false');
    expect(email.sends).toEqual([]);
  });

  it('6. Webhook Handler: a missing priority fails "normalize" with a PermanentNodeError, skips the rest, sends no email', async () => {
    const email = countingEmail();
    const result = await runWorkflow(loadFixture('workflow-6-webhook.json'), {
      input: { title: 'No priority given' },
      context: { email },
    });

    expect(result.status).toBe('failed');
    expect(result.nodeRuns.normalize).toMatchObject({
      state: 'failed',
      error: { name: 'PermanentNodeError', message: 'Transform: missing path(s) in input: priority' },
    });
    expect(states(result)).toMatchObject({ hook: 'success', isHigh: 'skipped', alert: 'skipped' });
    expect(email.sends).toEqual([]);
  });
});
