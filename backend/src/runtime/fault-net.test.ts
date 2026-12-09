import { describe, it, expect } from 'bun:test';
import {
  classifyUncaught,
  getFaultNetStats,
  isKnownBenignRejection,
  resetFaultNetStatsForTesting,
} from './fault-net';

// The install path registers real process handlers, which cannot be exercised
// inside the shared test process without corrupting the runner. The decision
// logic is pure and fully tested here; the wiring is verified live in the
// packaged-runtime chaos checks (a lane crash leaves the backend healthy).
describe('classifyUncaught', () => {
  const now = 1_000_000;

  it('classifies an isolated exception as contained', () => {
    expect(classifyUncaught(new Error('timer blew up'), [], now, 0)).toBe('contained');
  });

  it('classifies out-of-memory as fatal-immediate regardless of history', () => {
    expect(classifyUncaught(new Error('JavaScript heap out of memory'), [], now, 0)).toBe(
      'fatal-immediate',
    );
    // Even the first occurrence is immediately fatal — memory exhaustion
    // corrupts everything downstream.
    expect(classifyUncaught(new Error('allocation failed'), [now - 50_000], now, 1)).toBe(
      'fatal-immediate',
    );
  });

  it('escalates to systemic on the third uncaught exception inside the window', () => {
    const two = [now - 10_000, now - 5_000];
    expect(classifyUncaught(new Error('x'), two, now, 2)).toBe('systemic');
  });

  it('does not escalate when prior exceptions are outside the window', () => {
    const old = [now - 120_000, now - 90_000];
    expect(classifyUncaught(new Error('x'), old, now, 2)).toBe('contained');
  });

  it('handles non-error throws without crashing the classifier', () => {
    expect(classifyUncaught('string failure', [], now, 0)).toBe('contained');
    expect(classifyUncaught(undefined, [], now, 0)).toBe('contained');
    expect(classifyUncaught(null, [], now, 0)).toBe('contained');
  });

  it('does not escalate while the lifetime contained count is below the cap', () => {
    // 19 prior contained exceptions spread far outside the window — the 20th
    // is still contained. Slow-burn corruption below the cap keeps running.
    const old = [now - 120_000];
    expect(classifyUncaught(new Error('x'), old, now, 19)).toBe('contained');
  });

  it('escalates to systemic once the lifetime cap is reached, even outside the window', () => {
    // 20 prior contained exceptions — all spaced beyond the window, so the
    // windowed check can never fire. The 21st escape is systemic anyway.
    const old = [now - 120_000, now - 90_000];
    expect(classifyUncaught(new Error('x'), old, now, 20)).toBe('systemic');
  });

  it('escalates to systemic beyond the lifetime cap with no prior timestamps at all', () => {
    // The timestamp array is window-trimmed by the handler, so a long-running
    // corrupt process reaches this state with an empty array.
    expect(classifyUncaught(new Error('x'), [], now, 40)).toBe('systemic');
  });

  it('still classifies out-of-memory as fatal-immediate beyond the lifetime cap', () => {
    expect(classifyUncaught(new Error('allocation failed'), [], now, 25)).toBe('fatal-immediate');
  });
});

describe('fault-net stats', () => {
  it('exposes the lifetime contained count alongside existing counters', () => {
    const stats = getFaultNetStats();
    expect(typeof stats.unhandledRejections).toBe('number');
    expect(typeof stats.containedUncaught).toBe('number');
    expect(typeof stats.lifetimeUncaught).toBe('number');
    expect(typeof stats.uncaughtInWindow).toBe('number');
  });

  it('resetFaultNetStatsForTesting zeroes every counter including the lifetime count', () => {
    resetFaultNetStatsForTesting();
    expect(getFaultNetStats()).toEqual({
      unhandledRejections: 0,
      containedUncaught: 0,
      lifetimeUncaught: 0,
      uncaughtInWindow: 0,
    });
  });
});

describe('known-harmless rejections', () => {
  it('the Codebuff parser resolution failure is not an error', () => {
    const rejection = {
      message: "ResolveMessage: Cannot find package 'web-tree-sitter' from '/$bunfs/root/x.js'",
    };
    expect(isKnownBenignRejection(rejection.message)).toBe(true);
    expect(isKnownBenignRejection(new Error('database is locked'))).toBe(false);
  });
});
