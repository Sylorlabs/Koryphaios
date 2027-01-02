import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  configureMonitors,
  createMonitor,
  disposeMonitors,
  getMonitor,
  listMonitors,
  runDueMonitorsNow,
} from './monitor-service';

const roots: string[] = [];

afterEach(async () => {
  disposeMonitors();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function storagePath(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'kory-monitors-'));
  roots.push(root);
  return join(root, 'monitors.json');
}

function runtime(accepted: boolean) {
  const calls: Array<Record<string, unknown>> = [];
  return {
    calls,
    kory: {
      startSessionTurn: async (input: Record<string, unknown>) => {
        calls.push(input);
        return accepted
          ? { accepted: true, completion: Promise.resolve({ status: 'completed' }) }
          : { accepted: false, result: { status: 'rejected' } };
      },
    } as never,
    sessions: {
      getActive: async () => ({ id: 'session-1' }),
    } as never,
  };
}

describe('monitor service', () => {
  test('fires a real session turn, advances the durable cadence, and reloads after restart', async () => {
    const path = await storagePath();
    const fake = runtime(true);
    await configureMonitors({ kory: fake.kory, sessions: fake.sessions, storagePath: path });

    const monitor = await createMonitor({
      sessionId: 'session-1',
      workingDirectory: '/tmp/project',
      prompt: 'Check the deploy and report only if it regressed.',
      intervalMs: 1_000,
    });
    monitor.nextRunAt = Date.now() - 1;
    await runDueMonitorsNow();

    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.sourceCommandId).toBe(`monitor-${monitor.id}-1`);
    expect(fake.calls[0]?.userMessage).toContain('Check the deploy');
    expect(getMonitor(monitor.id)?.runCount).toBe(1);

    const persisted = JSON.parse(await readFile(path, 'utf-8')) as {
      monitors: Array<{ id: string; runCount: number }>;
    };
    expect(persisted.monitors).toHaveLength(1);
    expect(persisted.monitors[0]?.runCount).toBe(1);

    disposeMonitors();
    await configureMonitors({ kory: fake.kory, sessions: fake.sessions, storagePath: path });
    expect(listMonitors('session-1').map((entry) => entry.id)).toEqual([monitor.id]);
  });

  test('a busy chat keeps the monitor pending instead of consuming its run', async () => {
    const path = await storagePath();
    const fake = runtime(false);
    await configureMonitors({ kory: fake.kory, sessions: fake.sessions, storagePath: path });

    const monitor = await createMonitor({
      sessionId: 'session-1',
      workingDirectory: '/tmp/project',
      prompt: 'Check the queue.',
      intervalMs: 1_000,
    });
    monitor.nextRunAt = Date.now() - 1;
    await runDueMonitorsNow();

    expect(fake.calls).toHaveLength(1);
    expect(getMonitor(monitor.id)?.runCount).toBe(0);
    expect(getMonitor(monitor.id)!.nextRunAt).toBeGreaterThan(Date.now());
  });

  test('a monitor cannot be cancelled by another chat', async () => {
    const path = await storagePath();
    const fake = runtime(true);
    await configureMonitors({ kory: fake.kory, sessions: fake.sessions, storagePath: path });
    const monitor = await createMonitor({
      sessionId: 'session-1',
      workingDirectory: '/tmp/project',
      prompt: 'Check.',
      intervalMs: 1_000,
    });
    const { cancelMonitor } = await import('./monitor-service');
    expect(await cancelMonitor(monitor.id, 'session-2')).toBeNull();
    expect(getMonitor(monitor.id)?.status).toBe('active');
  });
});

describe('monitor fatal-failure fail-fast', () => {
  function failingRuntime(outcome: 'fatal' | 'transient' | 'mixed') {
    const calls: Array<Record<string, unknown>> = [];
    let fireCount = 0;
    return {
      calls,
      kory: {
        startSessionTurn: async (input: Record<string, unknown>) => {
          calls.push(input);
          fireCount += 1;
          const completion =
            outcome === 'fatal' || (outcome === 'mixed' && fireCount % 2 === 1)
              ? Promise.reject(new Error('Session project folder is unavailable: /gone'))
              : outcome === 'transient'
                ? Promise.reject(new Error('provider upstream 502 bad gateway'))
                : Promise.resolve({
                    status: 'completed',
                    sessionId: 'session-1',
                    runId: 'r',
                    phase: 'idle',
                    reason: null,
                  });
          // Never let the floating rejection surface before the handler attaches.
          completion.catch(() => undefined);
          return { accepted: true, completion };
        },
      } as never,
      sessions: { getActive: async () => ({ id: 'session-1' }) } as never,
    };
  }

  async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
  }

  test('three consecutive fatal failures cancel the monitor and surface the error', async () => {
    const path = await storagePath();
    const fake = failingRuntime('fatal');
    await configureMonitors({ kory: fake.kory, sessions: fake.sessions, storagePath: path });
    const monitor = await createMonitor({
      sessionId: 'session-1',
      workingDirectory: '/tmp/project',
      prompt: 'Check the thing.',
      intervalMs: 1_000,
    });

    for (let strike = 1; strike <= 4; strike++) {
      monitor.nextRunAt = Date.now() - 1;
      await runDueMonitorsNow();
      await flushMicrotasks();
    }

    const final = getMonitor(monitor.id)!;
    expect(final.status).toBe('cancelled');
    expect(final.consecutiveFailures).toBe(3);
    expect(final.lastError).toContain('project folder is unavailable');
    // The 4th fire never happened: cancellation stopped the storm.
    expect(fake.calls.length).toBe(3);

    const persisted = JSON.parse(await readFile(path, 'utf-8')) as {
      monitors: Array<{ status: string; lastError?: string }>;
    };
    expect(persisted.monitors[0]?.status).toBe('cancelled');
    expect(persisted.monitors[0]?.lastError).toContain('project folder');
  });

  test('transient provider failures never count toward cancellation', async () => {
    const path = await storagePath();
    const fake = failingRuntime('transient');
    await configureMonitors({ kory: fake.kory, sessions: fake.sessions, storagePath: path });
    const monitor = await createMonitor({
      sessionId: 'session-1',
      workingDirectory: '/tmp/project',
      prompt: 'Check the thing.',
      intervalMs: 1_000,
    });

    for (let i = 0; i < 5; i++) {
      monitor.nextRunAt = Date.now() - 1;
      await runDueMonitorsNow();
      await flushMicrotasks();
    }

    const final = getMonitor(monitor.id)!;
    expect(final.status).toBe('active');
    expect(final.consecutiveFailures ?? 0).toBe(0);
    expect(fake.calls.length).toBe(5);
  });

  test('a successful run resets the strike count', async () => {
    const path = await storagePath();
    const fake = failingRuntime('mixed');
    await configureMonitors({ kory: fake.kory, sessions: fake.sessions, storagePath: path });
    const monitor = await createMonitor({
      sessionId: 'session-1',
      workingDirectory: '/tmp/project',
      prompt: 'Check the thing.',
      intervalMs: 1_000,
    });

    // fatal, success, fatal, success — the count never reaches 3.
    for (let i = 0; i < 6; i++) {
      monitor.nextRunAt = Date.now() - 1;
      await runDueMonitorsNow();
      await flushMicrotasks();
    }

    const final = getMonitor(monitor.id)!;
    expect(final.status).toBe('active');
    expect(final.consecutiveFailures ?? 0).toBeLessThan(3);
  });

  test('a fatal startSessionTurn throw counts as a strike', async () => {
    const path = await storagePath();
    const throwing = {
      calls: 0,
      kory: {
        startSessionTurn: async () => {
          throwing.calls += 1;
          throw new Error('Session project folder is unavailable: /gone');
        },
      } as never,
      sessions: { getActive: async () => ({ id: 'session-1' }) } as never,
    };
    await configureMonitors({
      kory: throwing.kory,
      sessions: throwing.sessions,
      storagePath: path,
    });
    const monitor = await createMonitor({
      sessionId: 'session-1',
      workingDirectory: '/tmp/project',
      prompt: 'Check.',
      intervalMs: 1_000,
    });

    for (let i = 0; i < 4; i++) {
      monitor.nextRunAt = Date.now() - 1;
      await runDueMonitorsNow();
      await flushMicrotasks();
    }

    expect(getMonitor(monitor.id)!.status).toBe('cancelled');
    expect(throwing.calls).toBe(3);
  });
});
