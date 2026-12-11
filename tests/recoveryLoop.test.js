import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { startRecoveryLoop, RECOVERY_INTERVAL_MS } from '../worker/recovery.js';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function deferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function captureLogger() {
  const lines = [];
  const logger = {
    info: (message) => lines.push(`info: ${message}`),
    warn: (message) => lines.push(`warn: ${message}`),
    error: (message) => lines.push(`error: ${message}`),
  };
  return { lines, logger };
}

describe('startRecoveryLoop', () => {
  it('throws a TypeError without a recoverOnce function', () => {
    expect(() => startRecoveryLoop({})).toThrow(TypeError);
  });

  it('runs a pass at once, then every 60 s', async () => {
    expect(RECOVERY_INTERVAL_MS).toBe(60_000);
    const recoverOnce = vi.fn(async () => []);
    const loop = startRecoveryLoop({ recoverOnce });
    try {
      expect(recoverOnce).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(recoverOnce).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(recoverOnce).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(recoverOnce).toHaveBeenCalledTimes(3);
    } finally {
      await loop.stop();
    }
  });

  it('skips ticks while the last pass is still running, so passes never overlap', async () => {
    const slow = deferred();
    let active = 0;
    let maxActive = 0;
    const recoverOnce = vi.fn(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        if (recoverOnce.mock.calls.length === 1) await slow.promise;
      } finally {
        active -= 1;
      }
    });
    const loop = startRecoveryLoop({ recoverOnce, intervalMs: 100 });
    try {
      await vi.advanceTimersByTimeAsync(350);
      expect(recoverOnce).toHaveBeenCalledTimes(1);

      slow.resolve();
      await vi.advanceTimersByTimeAsync(100);
      expect(recoverOnce).toHaveBeenCalledTimes(2);
      expect(maxActive).toBe(1);
    } finally {
      await loop.stop();
    }
  });

  it('logs a pass that fails as one line and keeps going', async () => {
    const { lines, logger } = captureLogger();
    let calls = 0;
    const recoverOnce = vi.fn(() => {
      calls += 1;
      if (calls === 1) return Promise.reject(new Error('boom'));
      if (calls === 2) throw new TypeError('thrown at once');
      return Promise.resolve([]);
    });
    const loop = startRecoveryLoop({ recoverOnce, intervalMs: 100, logger });
    try {
      await vi.advanceTimersByTimeAsync(100);
      await vi.advanceTimersByTimeAsync(100);
      expect(recoverOnce).toHaveBeenCalledTimes(3);
      expect(lines).toEqual([
        'error: recovery: pass failed: Error: boom',
        'error: recovery: pass failed: TypeError: thrown at once',
      ]);
    } finally {
      await loop.stop();
    }
  });

  it('stop() waits for the pass in progress, and no pass runs after it', async () => {
    const slow = deferred();
    const recoverOnce = vi.fn(() => slow.promise);
    const loop = startRecoveryLoop({ recoverOnce, intervalMs: 100 });

    const first = loop.stop();
    expect(loop.stop()).toBe(first);
    expect(loop.isStopped()).toBe(true);

    let stopped = false;
    first.then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(stopped).toBe(false);

    slow.resolve();
    await first;
    expect(stopped).toBe(true);

    await vi.advanceTimersByTimeAsync(500);
    expect(recoverOnce).toHaveBeenCalledTimes(1);
  });

  it('stop() with no pass in progress resolves at once', async () => {
    const recoverOnce = vi.fn(async () => []);
    const loop = startRecoveryLoop({ recoverOnce, intervalMs: 100 });
    await vi.advanceTimersByTimeAsync(0);
    await loop.stop();
    await vi.advanceTimersByTimeAsync(500);
    expect(recoverOnce).toHaveBeenCalledTimes(1);
  });

  it('its timer does not keep the process alive', async () => {
    const spy = vi.spyOn(globalThis, 'setInterval');
    const loop = startRecoveryLoop({ recoverOnce: async () => [] });
    try {
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.results[0].value.hasRef()).toBe(false);
    } finally {
      await loop.stop();
    }
  });
});
