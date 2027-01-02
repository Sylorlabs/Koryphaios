// Memory Management and Cleanup
// Domain: Centralized cleanup orchestration, memory leak prevention, resource disposal

import { serverLog } from '../logger';
import { laneInterval, type LaneTimer } from '../runtime/lanes';
import { getHeapStatistics } from 'node:v8';

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface CleanupHook {
  name: string;
  priority: number; // Lower = runs first (0-100)
  cleanup: () => void | Promise<void>;
}

export interface MemoryStats {
  nodeHeap: {
    total: number;
    used: number;
    limit: number;
    percentage: number;
  };
  resources: {
    activeSessions: number;
    pendingInputs: number;
    websocketClients: number;
    brokerSubscribers: number;
  };
}

// ─── Cleanup Registry ───────────────────────────────────────────────────────────

/**
 * Central registry for cleanup hooks.
 * Ensures all resources are properly disposed on shutdown.
 */
class CleanupRegistry {
  private hooks = new Map<string, CleanupHook>();
  private isShuttingDown = false;

  register(hook: CleanupHook): void {
    this.hooks.set(hook.name, hook);
    serverLog.debug({ hook: hook.name, priority: hook.priority }, 'Cleanup hook registered');
  }

  unregister(name: string): void {
    this.hooks.delete(name);
  }

  /**
   * Execute all cleanup hooks in priority order.
   * Critical resources (low priority) are cleaned up first.
   */
  async shutdown(): Promise<void> {
    if (this.isShuttingDown) {
      serverLog.warn('Shutdown already in progress');
      return;
    }

    this.isShuttingDown = true;
    serverLog.info({ hooksCount: this.hooks.size }, 'Starting cleanup shutdown');

    // Sort by priority (lower = first)
    const sortedHooks = Array.from(this.hooks.values()).sort((a, b) => a.priority - b.priority);

    for (const hook of sortedHooks) {
      try {
        serverLog.debug({ hook: hook.name }, 'Running cleanup hook');
        await Promise.resolve(hook.cleanup());
      } catch (err) {
        serverLog.error({ err, hook: hook.name }, 'Cleanup hook failed');
      }
    }

    this.hooks.clear();
    serverLog.info('Cleanup shutdown complete');
  }

  getHooks(): CleanupHook[] {
    return Array.from(this.hooks.values());
  }
}

// ─── Memory Monitor ─────────────────────────────────────────────────────────────

/**
 * Memory usage monitoring with configurable thresholds.
 */
class MemoryMonitor {
  private checkTimer: LaneTimer | null = null;
  private lastAlertTime = 0;
  private readonly ALERT_COOLDOWN_MS = 60000; // 1 minute
  // nodeHeap.percentage is expressed on a 0-100 scale. Keep these thresholds
  // on the same scale so ordinary sub-1% startup usage is never reported as
  // memory pressure.
  private readonly WARNING_THRESHOLD = 75;
  private readonly CRITICAL_THRESHOLD = 90;

  constructor(
    private getStats: () => MemoryStats,
    private onMemoryPressure: (level: 'warning' | 'critical', stats: MemoryStats) => void,
  ) {}

  start(intervalMs = 30000): void {
    if (this.checkTimer) return;

    // The lane contains a throwing check (records it, cools down on repeated
    // failure) — no inner catch needed.
    this.checkTimer = laneInterval('memory.pressure-monitor', intervalMs, () => {
      this.checkMemory();
    });

    serverLog.debug({ intervalMs }, 'Memory monitor started');
  }

  stop(): void {
    if (this.checkTimer) {
      this.checkTimer.stop();
      this.checkTimer = null;
      serverLog.debug('Memory monitor stopped');
    }
  }

  private checkMemory(): void {
    const stats = this.getStats();
    const usage = stats.nodeHeap.percentage;

    // Check warning threshold
    if (usage >= this.WARNING_THRESHOLD && usage < this.CRITICAL_THRESHOLD) {
      const now = Date.now();
      if (now - this.lastAlertTime >= this.ALERT_COOLDOWN_MS) {
        this.lastAlertTime = now;
        serverLog.warn(
          {
            usage: `${usage.toFixed(1)}%`,
            used: stats.nodeHeap.used,
            allocated: stats.nodeHeap.total,
            limit: stats.nodeHeap.limit,
          },
          'High memory usage detected',
        );
        this.onMemoryPressure('warning', stats);
      }
    }

    // Check critical threshold
    if (usage >= this.CRITICAL_THRESHOLD) {
      const now = Date.now();
      if (now - this.lastAlertTime >= this.ALERT_COOLDOWN_MS) {
        this.lastAlertTime = now;
        serverLog.error(
          {
            usage: `${usage.toFixed(1)}%`,
            used: stats.nodeHeap.used,
            allocated: stats.nodeHeap.total,
            limit: stats.nodeHeap.limit,
          },
          'Critical memory usage detected',
        );
        this.onMemoryPressure('critical', stats);
      }
    }
  }

  forceGC(): void {
    // Force garbage collection if --expose-gc is enabled
    if (typeof global.gc === 'function') {
      const before = this.getStats().nodeHeap.used;
      global.gc();
      const after = this.getStats().nodeHeap.used;
      const freed = before - after;
      serverLog.info(
        { before, after, freed: `${((freed / before) * 100).toFixed(2)}%` },
        'Forced garbage collection',
      );
    } else {
      serverLog.debug('--expose-gc not enabled, cannot force GC');
    }
  }
}

// ─── Session Tracker ────────────────────────────────────────────────────────────

/**
 * Track active sessions and trigger cleanup for abandoned ones.
 */
class SessionTracker {
  private activeSessions = new Map<
    string,
    { lastActivity: number; data: Record<string, unknown> }
  >();
  private cleanupTimer: LaneTimer | null = null;
  private readonly SESSION_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes

  register(sessionId: string, data: Record<string, unknown> = {}): void {
    this.activeSessions.set(sessionId, {
      lastActivity: Date.now(),
      data,
    });
  }

  updateActivity(sessionId: string): void {
    const session = this.activeSessions.get(sessionId);
    if (session) {
      session.lastActivity = Date.now();
    }
  }

  unregister(sessionId: string): void {
    this.activeSessions.delete(sessionId);
  }

  getActiveCount(): number {
    return this.activeSessions.size;
  }

  getSessionIds(): string[] {
    return Array.from(this.activeSessions.keys());
  }

  /**
   * One abandoned-session sweep: remove every tracked session idle beyond
   * SESSION_TIMEOUT_MS. This is the same work the periodic lane tick runs and
   * what critical memory pressure triggers on demand. Returns the removed ids.
   */
  sweepAbandonedSessions(now = Date.now()): string[] {
    const toRemove: string[] = [];

    for (const [id, session] of this.activeSessions) {
      const idleTime = now - session.lastActivity;
      if (idleTime > this.SESSION_TIMEOUT_MS) {
        toRemove.push(id);
      }
    }

    if (toRemove.length > 0) {
      serverLog.info(
        { count: toRemove.length, sessions: toRemove },
        'Cleaning up abandoned sessions',
      );
      for (const id of toRemove) {
        this.activeSessions.delete(id);
      }
    }
    return toRemove;
  }

  /**
   * Start periodic cleanup of abandoned sessions.
   */
  startCleanup(intervalMs = 5 * 60 * 1000): void {
    if (this.cleanupTimer) return;

    this.cleanupTimer = laneInterval('memory.session-cleanup', intervalMs, () => {
      this.sweepAbandonedSessions();
    });

    serverLog.debug({ intervalMs }, 'Session cleanup started');
  }

  stopCleanup(): void {
    if (this.cleanupTimer) {
      this.cleanupTimer.stop();
      this.cleanupTimer = null;
      serverLog.debug('Session cleanup stopped');
    }
  }

  clear(): void {
    this.activeSessions.clear();
  }
}

// ─── Singleton Instances ────────────────────────────────────────────────────────

export const cleanupRegistry = new CleanupRegistry();
export const sessionTracker = new SessionTracker();

let memoryMonitorInstance: MemoryMonitor | null = null;

/**
 * Initialize memory monitoring with stats collector.
 * `intervalMs` defaults to the monitor's own 30s cadence.
 */
export function initMemoryMonitor(
  getStats: () => MemoryStats,
  onMemoryPressure: (level: 'warning' | 'critical', stats: MemoryStats) => void,
  intervalMs?: number,
): MemoryMonitor {
  if (memoryMonitorInstance) {
    memoryMonitorInstance.stop();
  }

  memoryMonitorInstance = new MemoryMonitor(getStats, onMemoryPressure);
  memoryMonitorInstance.start(intervalMs);

  return memoryMonitorInstance;
}

export function getMemoryMonitor(): MemoryMonitor | null {
  return memoryMonitorInstance;
}

// ─── Memory Response Handler ─────────────────────────────────────────────────────

/**
 * One unit of real relief work run on critical memory pressure — e.g. the
 * abandoned-session cleanup sweep or an explicitly evictable cache flush.
 * Actions must only drop state that is designed to be dropped.
 */
export interface MemoryPressureReliefAction {
  /** Static name for logging/diagnostics. */
  name: string;
  /** Perform relief. May return a promise; failures are contained and logged. */
  run: () => void | Promise<unknown>;
}

/**
 * Default memory pressure handler.
 * - Warning: log and force GC when the runtime exposes it.
 * - Critical: log, force GC, then run every relief action — the abandoned-
 *   session cleanup sweep and any explicitly evictable caches the caller wired.
 *   The handler runs inside a monitoring callback: it must never throw, so
 *   every action is individually contained (sync throws caught, async
 *   rejections caught — never an unhandled rejection).
 */
export function createDefaultMemoryPressureHandler(
  reliefActions: MemoryPressureReliefAction[] = [],
): (level: 'warning' | 'critical', stats: MemoryStats) => void {
  return (level: 'warning' | 'critical', stats: MemoryStats) => {
    // Force GC if available — a GC failure must not escape either.
    try {
      if (typeof global.gc === 'function') {
        global.gc();
      }
    } catch (err) {
      serverLog.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Forced GC failed during memory pressure',
      );
    }

    if (level !== 'critical') return;

    serverLog.warn(
      {
        activeSessions: stats.resources.activeSessions,
        pendingInputs: stats.resources.pendingInputs,
        reliefActions: reliefActions.length,
      },
      'Critical memory pressure: running relief actions',
    );

    for (const action of reliefActions) {
      try {
        // Promise.resolve also covers thenables that are not Promise instances.
        Promise.resolve(action.run()).catch((err) => {
          serverLog.error(
            { action: action.name, err: err instanceof Error ? err.message : String(err) },
            'Memory-pressure relief action failed',
          );
        });
      } catch (err) {
        serverLog.error(
          { action: action.name, err: err instanceof Error ? err.message : String(err) },
          'Memory-pressure relief action failed',
        );
      }
    }
  };
}

// ─── Utility Functions ───────────────────────────────────────────────────────────

/**
 * Get current Node.js heap memory statistics.
 */
export function getHeapStats(): MemoryStats['nodeHeap'] {
  const mem = process.memoryUsage();
  const total = mem.heapTotal;
  const used = mem.heapUsed;
  // heapTotal is the currently allocated heap, not its capacity. Bun may also
  // report heapUsed slightly above heapTotal while its allocator is growing,
  // which previously produced impossible diagnostics such as "123.5% used".
  // Pressure thresholds must be measured against the runtime heap limit.
  const runtimeLimit = getHeapStatistics().heap_size_limit;
  const limit = Math.max(runtimeLimit || 0, total, used, 1);
  const percentage = Math.min(100, (used / limit) * 100);

  return {
    total,
    used,
    limit,
    percentage,
  };
}

/**
 * Create a cleanup hook that runs a function and logs errors.
 */
export function createCleanupHook(
  name: string,
  priority: number,
  cleanup: () => void | Promise<void>,
): CleanupHook {
  return {
    name,
    priority,
    cleanup: async () => {
      try {
        await Promise.resolve(cleanup());
      } catch (err) {
        serverLog.error({ err, hook: name }, 'Cleanup failed');
        throw err; // Re-throw to ensure it's logged by registry
      }
    },
  };
}

/**
 * Safe cleanup that catches and logs errors.
 */
export async function safeCleanup(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await Promise.resolve(fn());
  } catch (err) {
    serverLog.error({ err, cleanup: name }, 'Cleanup failed');
  }
}

// ─── Shutdown Signal Handlers ───────────────────────────────────────────────────

/**
 * Register signal handlers for graceful shutdown.
 */
export function registerShutdownHandlers(): void {
  const shutdown = async (signal: string) => {
    serverLog.info({ signal }, 'Received shutdown signal');
    try {
      await cleanupRegistry.shutdown();
      serverLog.info('Graceful shutdown complete');
    } catch (err) {
      serverLog.error(err, 'Shutdown failed');
      process.exit(1);
    }
    process.exit(0);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  serverLog.debug('Shutdown signal handlers registered');
}
