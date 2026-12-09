import { afterEach, describe, expect, test } from 'bun:test';
import {
  createDefaultMemoryPressureHandler,
  getMemoryMonitor,
  initMemoryMonitor,
  sessionTracker,
  type MemoryStats,
} from './cleanup';
import { BackgroundCleanupService } from './background-cleanup';

const services: BackgroundCleanupService[] = [];
afterEach(() => {
  for (const service of services.splice(0)) service.stop();
  sessionTracker.stopCleanup();
  sessionTracker.clear();
  getMemoryMonitor()?.stop();
});

function stats(percentage = 95): MemoryStats {
  return {
    nodeHeap: { total: 100, used: percentage, limit: 100, percentage },
    resources: {
      activeSessions: 2,
      pendingInputs: 1,
      websocketClients: 0,
      brokerSubscribers: 0,
    },
  };
}

/** Force one tracked session idle beyond the 30-minute abandonment timeout. */
function ageSession(sessionId: string): void {
  const sessions = (
    sessionTracker as unknown as {
      activeSessions: Map<string, { lastActivity: number }>;
    }
  ).activeSessions;
  sessions.get(sessionId)!.lastActivity = Date.now() - 40 * 60 * 1000;
}

describe('createDefaultMemoryPressureHandler', () => {
  test('critical pressure runs every relief action; warning runs none', () => {
    const ran: string[] = [];
    const handler = createDefaultMemoryPressureHandler([
      { name: 'sweep', run: () => void ran.push('sweep') },
      { name: 'cache-flush', run: () => void ran.push('cache-flush') },
    ]);

    handler('warning', stats(80));
    expect(ran).toEqual([]);

    handler('critical', stats(95));
    expect(ran).toEqual(['sweep', 'cache-flush']);
  });

  test('works with no relief actions configured', () => {
    const handler = createDefaultMemoryPressureHandler();
    expect(() => handler('critical', stats())).not.toThrow();
    expect(() => handler('warning', stats())).not.toThrow();
  });

  test('a throwing relief action is contained and later actions still run', () => {
    const ran: string[] = [];
    const handler = createDefaultMemoryPressureHandler([
      {
        name: 'boom',
        run: () => {
          ran.push('boom');
          throw new Error('relief exploded');
        },
      },
      { name: 'after', run: () => void ran.push('after') },
    ]);

    expect(() => handler('critical', stats())).not.toThrow();
    expect(ran).toEqual(['boom', 'after']);
  });

  test('a rejecting async relief action is contained — never an unhandled rejection', async () => {
    const ran: string[] = [];
    const handler = createDefaultMemoryPressureHandler([
      { name: 'async-bad', run: () => Promise.reject(new Error('nope')) },
      {
        name: 'async-ok',
        run: async () => {
          ran.push('async-ok');
        },
      },
    ]);

    expect(() => handler('critical', stats())).not.toThrow();
    // Let the contained rejections/resolutions settle — the process must stay up.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ran).toEqual(['async-ok']);
  });
});

describe('sessionTracker.sweepAbandonedSessions', () => {
  test('sweeps only sessions idle beyond the timeout, on demand', () => {
    sessionTracker.register('stale');
    sessionTracker.register('fresh');
    ageSession('stale');

    const removed = sessionTracker.sweepAbandonedSessions();
    expect(removed).toEqual(['stale']);
    expect(sessionTracker.getSessionIds()).toEqual(['fresh']);
  });

  test('is a no-op on an empty tracker', () => {
    expect(sessionTracker.sweepAbandonedSessions()).toEqual([]);
  });
});

describe('memory monitor', () => {
  test('reports critical pressure to the configured handler', () => {
    const levels: string[] = [];
    const monitor = initMemoryMonitor(
      () => stats(95),
      (level) => void levels.push(level),
    );
    // Drive the check directly — lane cadence is irrelevant to the assertion.
    (monitor as unknown as { checkMemory(): void }).checkMemory();
    expect(levels).toEqual(['critical']);
    monitor.stop();
  });

  test('reports warning pressure in the warning band', () => {
    const levels: string[] = [];
    const monitor = initMemoryMonitor(
      () => stats(80),
      (level) => void levels.push(level),
    );
    (monitor as unknown as { checkMemory(): void }).checkMemory();
    expect(levels).toEqual(['warning']);
    monitor.stop();
  });
});

describe('BackgroundCleanupService pressure wiring', () => {
  function mockKory(counters: { cleanupRuns: number }) {
    return {
      getMemoryStats: () => ({
        activeWorkers: 0,
        pendingUserInputs: 0,
        trackedSessions: 0,
        workerUsageEntries: 0,
      }),
      cleanupAbandonedResources: () => {
        counters.cleanupRuns++;
      },
      recoverDurableQuestionHandoffs: () => Promise.resolve({ requeued: 0, queued: 0 }),
      pruneResources: () => Promise.resolve(),
    };
  }

  test('critical pressure runs the same abandoned-resource sweep as the periodic tick', () => {
    const counters = { cleanupRuns: 0 };
    const service = new BackgroundCleanupService(
      mockKory(counters) as never,
      { clientCount: 0 } as never,
      {
        // Long intervals: only the on-demand pressure path should fire.
        cleanupIntervalMs: 60 * 60 * 1000,
        memoryCheckIntervalMs: 60 * 60 * 1000,
        pruneIntervalMs: 60 * 60 * 1000,
      },
    );
    services.push(service);
    service.start();

    sessionTracker.register('stale');
    ageSession('stale');

    const monitor = getMemoryMonitor();
    expect(monitor).not.toBeNull();
    const handler = (
      monitor as unknown as {
        onMemoryPressure(level: 'warning' | 'critical', stats: MemoryStats): void;
      }
    ).onMemoryPressure;

    // The handler itself is a monitoring callback — it must never throw, and
    // critical pressure must perform real relief, not just log.
    expect(() => handler('critical', stats())).not.toThrow();

    // 1. The same sweep the periodic cleanup timer runs fired immediately.
    expect(counters.cleanupRuns).toBe(1);
    // 2. The session-tracker sweep ran too — the stale entry is gone.
    expect(sessionTracker.getSessionIds()).not.toContain('stale');

    // Warning pressure stays log-and-GC only — no relief work.
    expect(() => handler('warning', stats(80))).not.toThrow();
    expect(counters.cleanupRuns).toBe(1);
  });

  test('critical pressure still completes when a relief action throws', () => {
    const counters = { cleanupRuns: 0 };
    const kory = mockKory(counters);
    kory.cleanupAbandonedResources = () => {
      counters.cleanupRuns++;
      throw new Error('sweep exploded');
    };
    const service = new BackgroundCleanupService(kory as never, { clientCount: 0 } as never, {
      cleanupIntervalMs: 60 * 60 * 1000,
      memoryCheckIntervalMs: 60 * 60 * 1000,
      pruneIntervalMs: 60 * 60 * 1000,
    });
    services.push(service);
    service.start();

    sessionTracker.register('stale');
    ageSession('stale');

    const handler = (
      getMemoryMonitor() as unknown as {
        onMemoryPressure(level: 'warning' | 'critical', stats: MemoryStats): void;
      }
    ).onMemoryPressure;
    expect(() => handler('critical', stats())).not.toThrow();
    // The tracker sweep ran before the throwing action — and nothing escaped.
    expect(sessionTracker.getSessionIds()).not.toContain('stale');
    expect(counters.cleanupRuns).toBe(1);
  });
});
