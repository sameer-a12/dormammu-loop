import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { runWorkflow } from '../shared/engine.js';

function loadFixture(fileName) {
  return JSON.parse(readFileSync(new URL(`./fixtures/${fileName}`, import.meta.url), 'utf8'));
}

function states(result) {
  return Object.fromEntries(Object.entries(result.nodeRuns).map(([id, run]) => [id, run.state]));
}

describe('demo workflows (in memory)', () => {
  it('1. Linear Basics: every node runs in order and the run succeeds', async () => {
    const sleep = vi.fn(async () => {});
    const result = await runWorkflow(loadFixture('workflow-1-linear-basics.json'), {
      input: { orderId: 'A-100', customer: { email: 'asha@example.com' }, amount: 499 },
      context: { sleep },
    });

    expect(result.status).toBe('success');
    expect(Object.keys(result.nodeRuns)).toEqual(['start', 'shape', 'wait', 'saveOrder', 'notify']);
    expect(Object.values(states(result))).toEqual(Array(5).fill('success'));
    expect(sleep).toHaveBeenCalledWith(2000);
    expect(result.nodeRuns.saveOrder.output).toEqual({
      orderId: 'A-100',
      email: 'asha@example.com',
      amount: 499,
      saved: true,
    });
    expect(result.nodeRuns.notify.output).toEqual({
      to: 'asha@example.com',
      orderId: 'A-100',
      subject: 'Order received',
    });
  });

  it('2. Parallel Diamond: Merge combines both branches and the run succeeds', async () => {
    const result = await runWorkflow(loadFixture('workflow-2-parallel-diamond.json'), {
      input: { product: 'keyboard' },
    });

    expect(result.status).toBe('success');
    expect(Object.values(states(result))).toEqual(Array(6).fill('success'));
    expect(result.nodeRuns.merge.output).toEqual({
      outputs: {
        fetchA: { product: 'keyboard', source: 'supplierA', price: 120 },
        fetchB: { product: 'keyboard', source: 'supplierB', price: 110 },
      },
      failed: [],
      skipped: [],
    });
    expect(result.nodeRuns.notify.output).toEqual({
      product: 'keyboard',
      priceA: 120,
      priceB: 110,
      subject: 'Price check',
    });
  });

  it.each([
    { temperature: 38, ran: 'alert', skipped: 'normalLog', branch: 'true' },
    { temperature: 30, ran: 'normalLog', skipped: 'alert', branch: 'false' },
  ])(
    '4. Branching: temperature $temperature runs "$ran", skips "$skipped", and the run succeeds',
    async ({ temperature, ran, skipped, branch }) => {
      const result = await runWorkflow(loadFixture('workflow-4-branching.json'), {
        input: { city: 'Pune', temperature },
      });

      expect(result.status).toBe('success');
      expect(result.nodeRuns.isHot).toMatchObject({ state: 'success', branch });
      expect(result.nodeRuns[ran].state).toBe('success');
      expect(result.nodeRuns[skipped].state).toBe('skipped');
    },
  );

  it('5. Failure Isolation: Flaky fails, the other branch succeeds, Merge keeps partial results, the run is failed', async () => {
    const result = await runWorkflow(loadFixture('workflow-5-failure-isolation.json'), {
      input: { orderId: 'A-100' },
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
    expect(result.nodeRuns.notify.output).toEqual({
      orderId: 'A-100',
      failedSteps: ['flaky'],
      subject: 'Partial results',
    });
  });
});
