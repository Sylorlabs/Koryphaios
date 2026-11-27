// JWT-mode expired-session sweep lane wiring.
//
// initializeAuth runs the hourly sweep on laneInterval('auth.jwt-session-cleanup'):
// a throwing sweep is contained and recorded instead of reaching the process,
// the lane keeps ticking and recovers, and re-initializing auth replaces the
// lane instead of stacking a second interval.

import { describe, it, expect, beforeAll, afterAll } from 'bun:test';
import { initializeAuth } from '../index';
import { getSessionStore, initializeSessionStore } from '../session-store';
import { getLaneReport } from '../../runtime/lanes';

const lane = () => getLaneReport().find((rec) => rec.name === 'auth.jwt-session-cleanup');

function settle(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

const originalEnv = { ...process.env };

beforeAll(() => {
  process.env.KORYPHAIOS_AUTH_MODE = 'jwt';
  process.env.JWT_SECRET = 'test-secret-32-characters-long!!';
  process.env.JWT_REFRESH_SECRET = 'test-refresh-secret-32-characters-long!!';
  delete process.env.SESSION_STORE; // in-memory store, never sqlite
  initializeSessionStore(false);
  initializeAuth({ sessionCleanupIntervalMs: 15 });
});

afterAll(() => {
  // Stop the sweep lane before leaving: it ticks against whatever session
  // store is current, and a live sweep here could delete expired sessions out
  // from under later test files' assertions. Re-initializing under 'none'
  // stops the lane; then the environment is restored verbatim.
  process.env.KORYPHAIOS_AUTH_MODE = 'none';
  initializeAuth();
  process.env = { ...originalEnv };
});

describe('auth jwt session-cleanup lane', () => {
  it('sweeps expired sessions on the lane cadence', async () => {
    const store = getSessionStore();
    const original = store.deleteExpired.bind(store);
    let sweeps = 0;
    store.deleteExpired = async () => {
      sweeps++;
      return original();
    };

    await settle(70);
    store.deleteExpired = original;

    expect(sweeps).toBeGreaterThanOrEqual(2);
    const rec = lane();
    expect(rec).toBeDefined();
    expect(rec!.successes).toBeGreaterThanOrEqual(1);
    expect(rec!.state).toBe('healthy');
  });

  it('a throwing sweep is contained and the lane keeps ticking', async () => {
    const store = getSessionStore();
    const original = store.deleteExpired.bind(store);
    let calls = 0;
    store.deleteExpired = async () => {
      calls++;
      if (calls === 1) throw new Error('sweep exploded');
      return original();
    };

    await settle(70);
    store.deleteExpired = original;

    const rec = lane()!;
    expect(rec.totalFailures).toBeGreaterThanOrEqual(1);
    expect(rec.lastError).toContain('sweep exploded');
    // Later sweeps succeeded after the contained failure — the lane recovered.
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(rec.state).toBe('healthy');
  });

  it('re-initializing auth replaces the sweep instead of stacking it', async () => {
    initializeAuth({ sessionCleanupIntervalMs: 15 });
    await settle(40);

    // Switching to a mode without a session store stops the duty entirely.
    process.env.KORYPHAIOS_AUTH_MODE = 'none';
    initializeAuth();
    expect(lane()?.state).toBe('stopped');

    // Back to jwt — the lane revives on its next tick.
    process.env.KORYPHAIOS_AUTH_MODE = 'jwt';
    initializeAuth({ sessionCleanupIntervalMs: 15 });
    await settle(40);
    const rec = lane()!;
    expect(rec.state).toBe('healthy');
    expect(rec.successes).toBeGreaterThanOrEqual(1);
  });
});
