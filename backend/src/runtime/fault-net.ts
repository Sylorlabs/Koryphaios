// Fault net — the process-level last resort, installed before everything else.
//
// Two rules drive the design, mirroring the bulkhead contract:
//
//   1. A lane-scoped fault must never take the process down. Most async work
//      is contained by lanes.ts; whatever still escapes reaches this net and
//      is absorbed with full diagnostics instead of crashing every lane.
//   2. A genuinely systemic failure must kill the process fast so the OS
//      supervisor (launchd KeepAlive / systemd Restart) resurrects a clean
//      backend. Half-dead is worse than down — the frontend's health sentinel
//      covers the UI for the few seconds a supervised restart takes.
//
// uncaughtException and unhandledRejection are deliberately different:
//
//   - unhandledRejection means one async operation failed without a catcher.
//     No synchronous state was left half-mutated, so the process is almost
//     always consistent. Contain always: log, count, continue.
//   - uncaughtException means a synchronous throw escaped a callback. That is
//     more dangerous because the throwing frame may have left its lane in a
//     half-updated state. The first few are contained (most are timer or
//     stream callbacks, which lanes make recoverable), but repeated uncaught
//     exceptions inside a short window prove systemic corruption — then the
//     net exits fast and lets the supervisor restart a clean process.
//
// Secure-memory wipe hooks run before any exit and once on process exit, so
// secrets are never left in a crashed heap. Cleanup hooks must never throw.

import { serverLog } from '../logger';

/** Uncaught exceptions inside this window count toward systemic failure. */
const SYSTEMIC_WINDOW_MS = 60_000;
/** This many uncaught exceptions inside the window prove systemic failure. */
const SYSTEMIC_THRESHOLD = 3;
/**
 * Absorbed uncaught exceptions over the whole process lifetime that prove
 * slow-burn corruption. One escape every 61+ seconds never fills the window
 * above, so a corrupting fault firing slowly is never caught by the windowed
 * check alone — but a process that has absorbed this many synchronous escapes
 * is definitionally corrupt. Once the lifetime count is reached the next
 * uncaught exception classifies as systemic regardless of spacing, so the
 * supervisor restarts a clean backend instead of absorbing escapes forever.
 */
const SYSTEMIC_LIFETIME_THRESHOLD = 20;

/**
 * Rejections from third-party code that are harmless here and would otherwise
 * be logged as errors on every use.
 *
 * The Codebuff SDK starts its tree-sitter parser from a constructor and never
 * awaits it. A compiled backend has no on-disk package to resolve the parser's
 * wasm from, so that floating promise always rejects. Kory only runs the SDK in
 * an empty disposable workspace, where there is nothing to parse, so the
 * parser is never needed.
 */
const KNOWN_BENIGN_REJECTIONS: readonly RegExp[] = [/Cannot find package 'web-tree-sitter'/];

export function isKnownBenignRejection(reason: unknown): boolean {
  const message = reason instanceof Error ? reason.message : String(reason ?? '');
  return KNOWN_BENIGN_REJECTIONS.some((pattern) => pattern.test(message));
}

export type FaultClass = 'fatal-immediate' | 'contained' | 'systemic';

const cleanupHooks: Array<() => void> = [];
const uncaughtTimestamps: number[] = [];
let unhandledRejectionCount = 0;
let containedUncaughtCount = 0;
// Every uncaught exception the net has classified this process lifetime. A
// still-running process only observes exceptions it contained (a
// fatal/systemic classification exits), so this is also the lifetime
// contained count. Scalar — cannot grow unboundedly.
let lifetimeUncaughtCount = 0;
let installed = false;

/** Register a best-effort cleanup hook for process-fatal exits. */
export function registerFaultCleanupHook(hook: () => void): void {
  cleanupHooks.push(hook);
}

function runCleanupHooks(): void {
  for (const hook of cleanupHooks) {
    try {
      hook();
    } catch {
      // Cleanup is best-effort at the fatal boundary — never throw here.
    }
  }
}

/**
 * Classify an uncaught exception. Pure decision logic, exported for tests.
 *
 * - fatal-immediate: the process cannot meaningfully continue (out of memory).
 * - systemic: repeated uncaught exceptions inside the window — corruption is
 *   compounding, so the supervisor must restart a clean process. Also reached
 *   when `priorContainedCount` hits the lifetime cap: escapes spaced beyond
 *   the window never fill it, but a process that has absorbed that many
 *   synchronous escapes is corrupt all the same.
 * - contained: an isolated escaped throw; the process continues and the lane
 *   registry/fault counters carry the evidence.
 *
 * `priorContainedCount` is the number of uncaught exceptions already absorbed
 * over the process lifetime; it does not include the current failure.
 */
export function classifyUncaught(
  error: unknown,
  priorTimestamps: readonly number[],
  now: number,
  priorContainedCount: number,
): FaultClass {
  const message = error instanceof Error ? error.message : String(error);
  if (/out of memory|OOM|allocation failed/i.test(message)) return 'fatal-immediate';
  const recent = priorTimestamps.filter((t) => now - t < SYSTEMIC_WINDOW_MS);
  // `priorTimestamps` does not yet include the current failure.
  if (recent.length + 1 >= SYSTEMIC_THRESHOLD) return 'systemic';
  // Slow burn: escapes too sparse to fill the window still compound over the
  // process lifetime. Half-dead is worse than down.
  if (priorContainedCount >= SYSTEMIC_LIFETIME_THRESHOLD) return 'systemic';
  return 'contained';
}

function boundedErrorDetail(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message.slice(0, 500),
      stack: typeof error.stack === 'string' ? error.stack.slice(0, 4000) : undefined,
    };
  }
  return { name: 'non-error', message: String(error).slice(0, 500) };
}

export interface FaultNetOptions {
  /** Process exit injection seam for tests. Defaults to process.exit. */
  exitFn?: (code: number) => never;
  /** Clock injection seam for tests. */
  nowFn?: () => number;
}

/**
 * Install the single process-wide fault net. Idempotent. Must be the first
 * runtime import in the server entry so no module-evaluated timer or promise
 * can escape classification.
 */
export function installFaultNet(opts: FaultNetOptions = {}): void {
  if (installed) return;
  installed = true;

  const exitFn = opts.exitFn ?? ((code: number) => process.exit(code));
  const nowFn = opts.nowFn ?? (() => Date.now());

  process.on('unhandledRejection', (reason) => {
    if (isKnownBenignRejection(reason)) {
      try {
        serverLog.debug({ err: boundedErrorDetail(reason) }, 'Ignored a known-harmless rejection');
      } catch {
        // Logging must never throw inside the fault net.
      }
      return;
    }
    unhandledRejectionCount++;
    try {
      serverLog.error(
        {
          err: boundedErrorDetail(reason),
          totalUnhandledRejections: unhandledRejectionCount,
        },
        'Unhandled rejection contained — a floating promise failed without a catcher. This is a bug in the originating lane; the process continues.',
      );
    } catch {
      // Logging must never throw inside the fault net.
    }
  });

  process.on('uncaughtException', (error) => {
    const now = nowFn();
    let cls: FaultClass;
    try {
      cls = classifyUncaught(error, uncaughtTimestamps, now, lifetimeUncaughtCount);
    } catch {
      cls = 'contained';
    }
    lifetimeUncaughtCount++;
    uncaughtTimestamps.push(now);
    // Trim the window so the array cannot grow unboundedly in a crash storm.
    while (uncaughtTimestamps.length > 0 && now - uncaughtTimestamps[0] > SYSTEMIC_WINDOW_MS) {
      uncaughtTimestamps.shift();
    }

    if (cls === 'contained') {
      containedUncaughtCount++;
      try {
        serverLog.error(
          {
            err: boundedErrorDetail(error),
            containedUncaught: containedUncaughtCount,
            lifetimeUncaught: lifetimeUncaughtCount,
            windowCount: uncaughtTimestamps.length,
          },
          'Uncaught exception contained — a synchronous throw escaped its lane. The process continues; repeated escapes trigger a supervised restart.',
        );
      } catch {
        // never throw from the net
      }
      return;
    }

    try {
      serverLog.fatal(
        {
          err: boundedErrorDetail(error),
          class: cls,
          lifetimeUncaught: lifetimeUncaughtCount,
          windowCount: uncaughtTimestamps.length,
        },
        cls === 'systemic'
          ? 'Systemic failure — repeated uncaught exceptions inside one window or over the process lifetime. Exiting so the OS supervisor restarts a clean backend.'
          : 'Fatal error — the process cannot continue. Exiting so the OS supervisor restarts a clean backend.',
      );
    } catch {
      // never throw from the net
    }
    runCleanupHooks();
    exitFn(1);
  });

  process.on('exit', () => {
    runCleanupHooks();
  });
}

/** Diagnostic counters for health output and tests. */
export function getFaultNetStats(): {
  unhandledRejections: number;
  containedUncaught: number;
  lifetimeUncaught: number;
  uncaughtInWindow: number;
} {
  const now = Date.now();
  return {
    unhandledRejections: unhandledRejectionCount,
    containedUncaught: containedUncaughtCount,
    lifetimeUncaught: lifetimeUncaughtCount,
    uncaughtInWindow: uncaughtTimestamps.filter((t) => now - t < SYSTEMIC_WINDOW_MS).length,
  };
}

/** Test-only: reset counters. Does not uninstall listeners. */
export function resetFaultNetStatsForTesting(): void {
  unhandledRejectionCount = 0;
  containedUncaughtCount = 0;
  lifetimeUncaughtCount = 0;
  uncaughtTimestamps.length = 0;
}
