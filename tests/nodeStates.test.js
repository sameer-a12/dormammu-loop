import { describe, it, expect } from 'vitest';
import {
  NodeState,
  transition,
  isFinal,
  IllegalTransitionError,
} from '../shared/nodeStates.js';

describe('node state machine', () => {
  it.each([
    ['pending', 'running'],
    ['pending', 'skipped'],
    ['running', 'success'],
    ['running', 'failed'],
  ])('allows %s -> %s', (from, to) => {
    expect(transition(from, to)).toBe(to);
  });

  it.each([
    ['pending', 'success'],
    ['pending', 'failed'],
    ['running', 'skipped'],
    ['running', 'pending'],
    ['success', 'running'],
    ['failed', 'pending'],
    ['skipped', 'running'],
    ['success', 'success'],
    ['banana', 'running'],
    ['constructor', 'running'],
  ])('rejects %s -> %s', (from, to) => {
    expect(() => transition(from, to)).toThrow(IllegalTransitionError);
  });

  it('puts from/to on the error', () => {
    try {
      transition('success', 'running');
    } catch (err) {
      expect(err.from).toBe('success');
      expect(err.to).toBe('running');
      return;
    }
    throw new Error('expected a throw');
  });

  it('knows which states are final', () => {
    expect(isFinal(NodeState.SUCCESS)).toBe(true);
    expect(isFinal(NodeState.FAILED)).toBe(true);
    expect(isFinal(NodeState.SKIPPED)).toBe(true);
    expect(isFinal(NodeState.PENDING)).toBe(false);
    expect(isFinal(NodeState.RUNNING)).toBe(false);
  });
});
