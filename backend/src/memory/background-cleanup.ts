// Background Cleanup Service
// Domain: Periodic cleanup of abandoned resources to prevent memory leaks

import type { KoryManager } from '../kory/manager';
import type { WSManager } from '../ws/ws-manager';
import {
  sessionTracker,
  initMemoryMonitor,
  getMemoryMonitor,
  getHeapStats,
  createDefaultMemoryPressureHandler,
} from './cleanup';
import { getTotalBrokerSubscribers } from '../pubsub';
import { serverLog } from '../logger';
import { laneInterval, type LaneTimer } from '../runtime/lanes';
import { getOrderedEventLog } from '../ws/ordered-event-log';
import { pruneManagedRuntimeData } from '../runtime/data-retention';

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface BackgroundCleanupConfig {
  /** Interval between cleanup runs (default: 5 minutes) */
  cleanupIntervalMs?: number;
  /** Interval between memory monitoring checks (default: 30 seconds) */
  memoryCheckIntervalMs?: number;
  /** Whether to enable automatic GC on memory pressure (default: true) */
  autoGC?: boolean;
  /** Checkpoint retention period in days. Checkpoints older than this are pruned. @default 30 */
  checkpointRetentionDays?: number;
  /** Interval between git resource prune runs (default: 1 hour). Pruning
   *  scans checkpoint refs, so it runs less frequently than session cleanup. */
  pruneIntervalMs?: number;
}

// ─── Background Cleanup Service ───────────────────────────────────────────────────

export class BackgroundCleanupService {
  private cleanupTimer: LaneTimer | null = null;
  private pruneTimer: LaneTimer | null = null;
  private isRunning = false;
  private config: Required<BackgroundCleanupConfig>;

  constructor(
    private kory: KoryManager,
    private wsManager: WSManager,
    config: BackgroundCleanupConfig = {},
  ) {
    this.config = {
      cleanupIntervalMs: config.cleanupIntervalMs ?? 5 * 60 * 1000, // 5 minutes
      memoryCheckIntervalMs: config.memoryCheckIntervalMs ?? 30 * 1000, // 30 seconds
      autoGC: config.autoGC ?? true,
      checkpointRetentionDays: config.checkpointRetentionDays ?? 30,
      pruneIntervalMs: config.pruneIntervalMs ?? 60 * 60 * 1000, // 1 hour
    };
  }

  /**
   * Start the background cleanup service.
   */
  start(): void {
    if (this.isRunning) {
      serverLog.warn('Background cleanup service already running');
      return;
    }

    this.isRunning = true;

    // Start session tracker cleanup
    sessionTracker.startCleanup(this.config.cleanupIntervalMs);

    // Start memory monitoring. Critical pressure gets real relief, not just a
    // log line: the same abandoned-session sweep the periodic timer runs, this
    // service's own resource cleanup, and the notes caches that exist to be
    // invalidated. Each action is individually contained inside the handler.
    initMemoryMonitor(
      () => this.getMemoryStats(),
      createDefaultMemoryPressureHandler([
        {
          name: 'abandoned-session-sweep',
          run: () => {
            sessionTracker.sweepAbandonedSessions();
          },
        },
        {
          name: 'abandoned-resource-cleanup',
          run: () => this.performCleanup(),
        },
        {
          name: 'notes-cache-invalidation',
          // Lazy import keeps this module free of the notes-service import graph.
          run: async () => {
            (await import('../notes/notes-service')).invalidateNotesCache();
          },
        },
      ]),
      this.config.memoryCheckIntervalMs,
    );

    // Start periodic resource cleanup (session cleanup — every 5 min). The
    // lane contains a throwing tick; performCleanup also catches internally.
    this.cleanupTimer = laneInterval('memory.resource-cleanup', this.config.cleanupIntervalMs, () =>
      this.performCleanup(),
    );

    // Start periodic git resource pruning (checkpoint/worktree refs — every 1 hour).
    // Runs on a slower interval because it scans git refs, which is more expensive
    // than the in-memory session cleanup. laneInterval awaits the task serially,
    // so a slow prune can never overlap the next tick.
    this.pruneTimer = laneInterval(
      'memory.resource-prune',
      this.config.pruneIntervalMs,
      async () => {
        try {
          await this.kory.pruneResources(this.config.checkpointRetentionDays);
        } catch (err) {
          serverLog.warn(
            { err: err instanceof Error ? err.message : String(err) },
            'Periodic prune failed',
          );
        }
        // Ordered session event log retention (B7) runs on the same hourly tick.
        // Awaited inside the lane: serial ticks never overlap, and a rejection is
        // contained by the lane rather than floating.
        await this.pruneEventLog();
        try {
          await pruneManagedRuntimeData({ retentionDays: this.config.checkpointRetentionDays });
        } catch (err) {
          serverLog.warn(
            { err: err instanceof Error ? err.message : String(err) },
            'Runtime data retention failed',
          );
        }
      },
    );

    serverLog.info(
      {
        cleanupInterval: `${this.config.cleanupIntervalMs / 1000}s`,
        pruneInterval: `${this.config.pruneIntervalMs / 1000}s`,
        memoryCheckInterval: `${this.config.memoryCheckIntervalMs / 1000}s`,
      },
      'Background cleanup service started',
    );
  }

  /** Delete event-log rows past the retention window, keeping each session's newest events.
   *  The yielding variant spreads the work across macrotasks: a heavy retention pass
   *  must never wedge the one event loop every stream and request shares. */
  private async pruneEventLog(): Promise<void> {
    try {
      const { deleted } = await getOrderedEventLog().pruneYielding();
      if (deleted > 0) serverLog.info({ deleted }, 'Pruned ordered session events');
    } catch (err) {
      serverLog.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Ordered session event prune failed',
      );
    }
  }

  /**
   * Stop the background cleanup service.
   */
  stop(): void {
    if (!this.isRunning) return;

    this.isRunning = false;

    // Stop cleanup timer
    if (this.cleanupTimer) {
      this.cleanupTimer.stop();
      this.cleanupTimer = null;
    }

    // Stop prune timer
    if (this.pruneTimer) {
      this.pruneTimer.stop();
      this.pruneTimer = null;
    }

    // Stop session tracker
    sessionTracker.stopCleanup();

    // Stop memory monitor
    const monitor = getMemoryMonitor();
    if (monitor) {
      monitor.stop();
    }

    serverLog.info('Background cleanup service stopped');
  }

  /**
   * Perform a one-time cleanup run.
   * Can be called manually to trigger immediate cleanup.
   */
  performCleanup(): void {
    try {
      const beforeStats = this.getMemoryStats();

      // Cleanup abandoned resources in KoryManager
      this.kory.cleanupAbandonedResources();

      // A process can lose a claimed answered-question handoff without the
      // backend itself restarting (for example, a provider stack crashes while
      // the server remains alive). Periodically requeue expired leases so the
      // durable command does not depend on another deployment to make progress.
      void this.kory.recoverDurableQuestionHandoffs().catch((err) => {
        serverLog.warn(
          { err: err instanceof Error ? err.message : String(err) },
          'Durable answered-question handoff recovery failed',
        );
      });

      // Note: git resource pruning (worktree refs, old checkpoints) runs on
      // a separate slower interval (pruneIntervalMs, default 1h) via
      // pruneInterval — see start(). It's not triggered here because it
      // scans git refs, which is more expensive than in-memory cleanup.

      // Get memory stats after cleanup
      const afterStats = this.getMemoryStats();

      serverLog.debug(
        {
          before: {
            heapUsed: `${(beforeStats.nodeHeap.used / 1024 / 1024).toFixed(2)}MB`,
            activeSessions: beforeStats.resources.activeSessions,
          },
          after: {
            heapUsed: `${(afterStats.nodeHeap.used / 1024 / 1024).toFixed(2)}MB`,
            activeSessions: afterStats.resources.activeSessions,
          },
          freed: `${((beforeStats.nodeHeap.used - afterStats.nodeHeap.used) / 1024 / 1024).toFixed(2)}MB`,
        },
        'Background cleanup completed',
      );
    } catch (err) {
      serverLog.error(err, 'Background cleanup failed');
    }
  }

  /**
   * Get current memory statistics.
   */
  getMemoryStats(): {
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
  } {
    const koryStats = this.kory.getMemoryStats();
    const heap = getHeapStats();

    return {
      nodeHeap: heap,
      resources: {
        activeSessions: koryStats.activeWorkers,
        pendingInputs: koryStats.pendingUserInputs,
        websocketClients: this.wsManager.clientCount,
        brokerSubscribers: getTotalBrokerSubscribers(),
      },
    };
  }

  /**
   * Force garbage collection (if --expose-gc is enabled).
   */
  forceGC(): void {
    if (typeof global.gc === 'function') {
      const before = this.getMemoryStats();
      global.gc();
      const after = this.getMemoryStats();
      const freed = before.nodeHeap.used - after.nodeHeap.used;
      serverLog.info(
        {
          before: `${(before.nodeHeap.used / 1024 / 1024).toFixed(2)}MB`,
          after: `${(after.nodeHeap.used / 1024 / 1024).toFixed(2)}MB`,
          freed: `${(freed / 1024 / 1024).toFixed(2)}MB`,
        },
        'Forced garbage collection',
      );
    } else {
      serverLog.warn('--expose-gc not enabled, cannot force GC');
    }
  }
}

// ─── Convenience Function ────────────────────────────────────────────────────────

/**
 * Create and start a background cleanup service.
 *
 * @param kory - KoryManager instance
 * @param wsManager - WSManager instance
 * @param config - Cleanup configuration
 * @returns BackgroundCleanupService instance
 */
export function startBackgroundCleanup(
  kory: KoryManager,
  wsManager: WSManager,
  config?: BackgroundCleanupConfig,
): BackgroundCleanupService {
  const service = new BackgroundCleanupService(kory, wsManager, config);
  service.start();
  return service;
}
