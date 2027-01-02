// Lane runtime — fault-isolation bulkheads for in-process background work.
//
// The backend is one process with many independent duties (catalog refresh,
// device probing, goal checkpoints, session monitors, relay links…). Before
// this module, every one of them shared a single failure domain: a throw in a
// timer callback or a rejected floating promise became a process-level event,
// so one broken lane could kill every lane.
//
// A lane is a named, statically-scoped unit of background work. The lane
// runtime provides three containment primitives:
//
//   laneInterval(name, ms, fn)  — a setInterval whose every tick is contained.
//   laneRun(name, fn)           — a floating promise whose rejection is contained.
//   laneWrap(name, fn)          — a synchronous callback wrapper (PTY data,
//                                 subscriber fan-out, foreign event hooks).
//
// Containment means: the error is caught inside the lane, recorded in the
// lane registry with bounded detail, and never propagates to the process.
// Lanes self-heal: consecutive failures open a cooldown (the lane keeps
// ticking but the task is skipped), and the lane automatically retries after
// the cooldown — mirroring circuit-breaker semantics without killing the
// timer itself. A lane is never permanently halted by failures; only an
// explicit stopLane() removes it. Permanent halting is reserved for the
// process-level fault net when failure is systemic (see fault-net.ts).
//
// Lane names must be STATIC — never include session ids, user input, or
// unbounded values, because the registry is process-lifetime state. Dynamic
// work belongs to a static lane name that describes the duty, not the subject.

import { serverLog } from '../logger';
import { beginActivity } from './activity';

export type LaneState = 'healthy' | 'degraded' | 'cooling-down' | 'stopped';

export interface LaneRecord {
  name: string;
  state: LaneState;
  /** Ticks/runs that completed without throwing. */
  successes: number;
  /** Contained failures since the last success. */
  consecutiveFailures: number;
  totalFailures: number;
  /** Times the lane entered cooldown and then resumed work. */
  recoveries: number;
  lastError: string | null;
  lastFailureAt: number | null;
  lastSuccessAt: number | null;
  /** While in the future, task invocations are skipped (cooldown). */
  cooldownUntil: number | null;
  /** Wall time of the most recent completed invocation, when measured. */
  lastDurationMs: number | null;
  /** Slowest invocation ever recorded. Lanes are where event-loop pressure
   *  hides: a lane whose ticks grow long over uptime is the smoking gun for
   *  degradation that health probes only feel as lag. */
  maxDurationMs: number | null;
  /** Cumulative wall time across measured invocations; pair with
   *  successes + totalFailures for a mean. */
  totalDurationMs: number;
  /**
   * Ticks abandoned because their promise never settled within
   * tickTimeoutMs. A hung tick is also counted as a normal failure, so the
   * lane degrades through the usual path; this counter exists so operators
   * can distinguish "task kept throwing" from "task wedged forever".
   */
  timedOutTicks: number;
}

export interface LaneOptions {
  /** Consecutive failures before the lane cools down. Default 5. */
  failureThreshold?: number;
  /** How long the lane skips work after tripping. Default 60s. */
  cooldownMs?: number;
  /** Unref the underlying timer. Default true for intervals. */
  unref?: boolean;
  /**
   * Per-tick hang budget for laneInterval. A tick whose promise has not
   * settled within this window is recorded as a lane failure and abandoned
   * so the lane keeps ticking. Default 10 minutes — generous enough that no
   * legitimate tick false-fires, tight enough that a wedged duty is
   * detected same-hour instead of silently dying forever.
   */
  tickTimeoutMs?: number;
}

const DEFAULT_FAILURE_THRESHOLD = 5;
const DEFAULT_COOLDOWN_MS = 60_000;
const DEFAULT_TICK_TIMEOUT_MS = 600_000;
const MAX_ERROR_DETAIL = 400;

const lanes = new Map<string, LaneRecord>();

function recordFor(name: string): LaneRecord {
  let rec = lanes.get(name);
  if (!rec) {
    rec = {
      name,
      state: 'healthy',
      successes: 0,
      consecutiveFailures: 0,
      totalFailures: 0,
      recoveries: 0,
      lastError: null,
      lastFailureAt: null,
      lastSuccessAt: null,
      cooldownUntil: null,
      timedOutTicks: 0,
      lastDurationMs: null,
      maxDurationMs: null,
      totalDurationMs: 0,
    };
    lanes.set(name, rec);
  }
  return rec;
}

function boundedError(error: unknown): string {
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return raw.length > MAX_ERROR_DETAIL ? `${raw.slice(0, MAX_ERROR_DETAIL)}…` : raw;
}

function recordDuration(rec: LaneRecord, durationMs: number | undefined): void {
  if (durationMs === undefined || !Number.isFinite(durationMs)) return;
  rec.lastDurationMs = durationMs;
  rec.totalDurationMs += durationMs;
  if (rec.maxDurationMs === null || durationMs > rec.maxDurationMs) {
    rec.maxDurationMs = durationMs;
  }
}

function recordSuccess(rec: LaneRecord, durationMs?: number): void {
  rec.successes++;
  rec.consecutiveFailures = 0;
  rec.lastSuccessAt = Date.now();
  if (rec.state !== 'stopped') rec.state = 'healthy';
  recordDuration(rec, durationMs);
}

function recordFailure(
  rec: LaneRecord,
  error: unknown,
  opts: Required<LaneOptions>,
  durationMs?: number,
): void {
  recordDuration(rec, durationMs);
  rec.consecutiveFailures++;
  rec.totalFailures++;
  rec.lastFailureAt = Date.now();
  rec.lastError = boundedError(error);
  if (rec.state === 'stopped') return;
  if (rec.consecutiveFailures >= opts.failureThreshold) {
    rec.cooldownUntil = Date.now() + opts.cooldownMs;
    rec.state = 'cooling-down';
    serverLog.warn(
      {
        lane: rec.name,
        consecutiveFailures: rec.consecutiveFailures,
        cooldownMs: opts.cooldownMs,
        err: rec.lastError,
      },
      'Lane cooling down after repeated failures — work skipped until cooldown expires',
    );
  } else {
    rec.state = 'degraded';
  }
  serverLog.warn(
    { lane: rec.name, err: rec.lastError, consecutiveFailures: rec.consecutiveFailures },
    'Lane task failed — contained',
  );
}

function laneCoolingDown(rec: LaneRecord): boolean {
  if (rec.cooldownUntil === null) return false;
  if (Date.now() >= rec.cooldownUntil) {
    // Cooldown expired: the lane gets one fresh attempt. Recovery is only
    // recorded when that attempt actually succeeds; if it fails the failure
    // counter re-trips the cooldown immediately.
    rec.cooldownUntil = null;
    rec.state = 'degraded';
    rec.recoveries++;
    serverLog.info({ lane: rec.name, recoveries: rec.recoveries }, 'Lane resuming after cooldown');
    return false;
  }
  return true;
}

function normalizeOpts(opts: LaneOptions | undefined): Required<LaneOptions> {
  const tickTimeoutMs = opts?.tickTimeoutMs;
  return {
    failureThreshold: opts?.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD,
    cooldownMs: opts?.cooldownMs ?? DEFAULT_COOLDOWN_MS,
    unref: opts?.unref ?? true,
    tickTimeoutMs:
      tickTimeoutMs !== undefined && Number.isFinite(tickTimeoutMs) && tickTimeoutMs > 0
        ? tickTimeoutMs
        : DEFAULT_TICK_TIMEOUT_MS,
  };
}

/**
 * Run one unit of lane work with full containment. Both synchronous throws
 * and asynchronous rejections are captured. Returns true when the work
 * completed without failing. Never throws, never rejects.
 */
export async function runContained(
  name: string,
  fn: () => unknown | Promise<unknown>,
  opts?: LaneOptions,
): Promise<boolean> {
  const o = normalizeOpts(opts);
  const rec = recordFor(name);
  // A stopped lane revives when new work arrives: lane names are static duty
  // names, so a restarted timer or re-initialized module must never find its
  // lane permanently dead because an earlier timer generation was stopped.
  if (rec.state === 'stopped') rec.state = 'healthy';
  if (laneCoolingDown(rec)) return false;
  const startedAt = performance.now();
  try {
    await fn();
    recordSuccess(rec, performance.now() - startedAt);
    return true;
  } catch (error) {
    recordFailure(rec, error, o, performance.now() - startedAt);
    return false;
  }
}

/**
 * Synchronous containment for callbacks invoked by foreign event sources —
 * PTY data hooks, subscriber fan-out, stream handlers. The error never
 * reaches the caller's frame. Because these callbacks fire at high frequency,
 * logging is left to the lane registry; use a distinct lane name per duty.
 *
 * Deliberately no hung-tick timeout here: a synchronous callback cannot be
 * timed out in-thread (it blocks the event loop by definition), and a
 * promise a hook sneaks back is fire-and-forget fan-out — a hang does not
 * serialize or starve later invocations, so there is no wedged-lane state
 * to detect. Hang detection belongs to laneInterval, the one primitive
 * whose serialization a hung promise can freeze forever.
 */
export function laneWrap<T extends unknown[], R>(
  name: string,
  fn: (...args: T) => R,
  opts?: LaneOptions,
): (...args: T) => R | undefined {
  const o = normalizeOpts(opts);
  return (...args: T): R | undefined => {
    const rec = recordFor(name);
    // Same revive rule as runContained: a restarted duty must never find its
    // static lane dead because an earlier generation was stopped.
    if (rec.state === 'stopped') rec.state = 'healthy';
    if (laneCoolingDown(rec)) return undefined;
    const startedAt = performance.now();
    try {
      const result = fn(...args);
      // A callback may sneakily return a promise; contain its rejection too
      // so a sync-looking hook cannot become an unhandled rejection.
      if (result instanceof Promise) {
        result.then(
          () => recordSuccess(rec, performance.now() - startedAt),
          (error) => recordFailure(rec, error, o, performance.now() - startedAt),
        );
        return undefined;
      }
      recordSuccess(rec, performance.now() - startedAt);
      return result;
    } catch (error) {
      recordFailure(rec, error, o, performance.now() - startedAt);
      return undefined;
    }
  };
}

export interface LaneTimer {
  stop(): void;
}

/**
 * A setInterval whose ticks can never escape the lane. Async tasks are
 * awaited serially — a slow tick never overlaps itself. A tick whose
 * promise never settles is timed out after tickTimeoutMs, recorded as a
 * lane failure, and abandoned so the lane keeps ticking instead of dying
 * silently. When the task throws or rejects repeatedly the lane cools down
 * instead of dying, and resumes automatically. This is the ONLY correct way
 * to run a periodic background duty in the backend; raw setInterval
 * callbacks are process-killers.
 */
export function laneInterval(
  name: string,
  intervalMs: number,
  task: () => unknown | Promise<unknown>,
  opts?: LaneOptions,
): LaneTimer {
  const o = normalizeOpts(opts);
  // Serialization is per GENERATION, not a bare boolean. A tick that hangs
  // is timed out and abandoned, freeing the slot for the next generation;
  // the abandoned promise still floats (a promise cannot be cancelled), so
  // its eventual settlement is ignored by generation check — once a
  // generation times out, its settlement never touches lane accounting.
  let inFlight: number | null = null;
  let generation = 0;
  // The most recently armed tick timeout, so stop() can disarm it. Each
  // generation also holds its own timeout in closure — a late-settling
  // abandoned tick must never clear a newer generation's timer.
  let activeTickTimeout: ReturnType<typeof setTimeout> | null = null;

  const runTick = (): void => {
    if (inFlight !== null) return;
    const gen = ++generation;
    inFlight = gen;

    const rec = recordFor(name);
    // Same revive rule as runContained: a restarted duty must never find
    // its static lane dead because an earlier timer generation was stopped.
    if (rec.state === 'stopped') rec.state = 'healthy';
    if (laneCoolingDown(rec)) {
      inFlight = null;
      return;
    }

    const timeout = setTimeout(() => {
      if (activeTickTimeout === timeout) activeTickTimeout = null;
      if (inFlight !== gen) return; // generation already settled normally
      inFlight = null; // free the slot — subsequent ticks run again
      rec.timedOutTicks++;
      recordFailure(
        rec,
        new Error(
          `lane tick exceeded tickTimeoutMs (${o.tickTimeoutMs}ms) — the tick promise never settled; the lane is likely wedged`,
        ),
        o,
      );
    }, o.tickTimeoutMs);
    activeTickTimeout = timeout;
    // The timeout must never keep the process alive on its own.
    if (typeof timeout.unref === 'function') timeout.unref();

    // Shared settlement path for sync throws and async outcomes. Accounting
    // only lands while this generation is still the in-flight one; for a
    // timed-out generation this is a no-op — which is also the catch that
    // keeps the abandoned promise from becoming an unhandled rejection.
    const settle = (account: () => void): void => {
      clearTimeout(timeout);
      if (activeTickTimeout === timeout) activeTickTimeout = null;
      if (inFlight !== gen) return;
      inFlight = null;
      account();
    };

    const startedAt = performance.now();
    const elapsed = (): number => performance.now() - startedAt;
    const endActivity = beginActivity(`lane:${name}`);
    try {
      Promise.resolve(task())
        .finally(endActivity)
        .then(
          () => settle(() => recordSuccess(rec, elapsed())),
          (error) => settle(() => recordFailure(rec, error, o, elapsed())),
        );
    } catch (error) {
      endActivity();
      settle(() => recordFailure(rec, error, o, elapsed()));
    }
  };

// eslint-disable-next-line no-restricted-globals -- lanes.ts is the lane timer implementation itself
  const timer = setInterval(runTick, intervalMs);
  if (o.unref && typeof timer.unref === 'function') timer.unref();
  return {
    stop() {
      clearInterval(timer);
      if (activeTickTimeout !== null) {
        clearTimeout(activeTickTimeout);
        activeTickTimeout = null;
      }
      const rec = lanes.get(name);
      if (rec && rec.state !== 'stopped') rec.state = 'stopped';
    },
  };
}

/**
 * Containment for intentional floating promises. The rejection is recorded
 * against the lane instead of reaching the process as an unhandledRejection.
 * Optional retries use exponential backoff starting at retryDelayMs.
 */
export function laneRun(
  name: string,
  fn: () => Promise<unknown>,
  opts?: LaneOptions & { retries?: number; retryDelayMs?: number },
): void {
  const retries = opts?.retries ?? 0;
  const delay = opts?.retryDelayMs ?? 1_000;
  const attempt = async (remaining: number): Promise<void> => {
    const ok = await runContained(name, fn, opts);
    if (!ok && remaining > 0) {
      const attemptIndex = retries - remaining;
      await new Promise((r) => setTimeout(r, delay * 2 ** attemptIndex));
      return attempt(remaining - 1);
    }
  };
  void attempt(retries);
}

/** Snapshot of every lane for health diagnostics. Additive, read-only. */
export function getLaneReport(): LaneRecord[] {
  return Array.from(lanes.values()).map((rec) => ({ ...rec }));
}

/** Lane summary counts for compact health output. */
export function getLaneSummary(): {
  total: number;
  healthy: number;
  degraded: number;
  coolingDown: number;
} {
  let healthy = 0;
  let degraded = 0;
  let coolingDown = 0;
  for (const rec of lanes.values()) {
    if (rec.state === 'healthy' || rec.state === 'stopped') healthy++;
    else if (rec.state === 'cooling-down') coolingDown++;
    else degraded++;
  }
  return { total: lanes.size, healthy, degraded, coolingDown };
}

/** Test-only: forget all lane state. */
export function resetLanesForTesting(): void {
  lanes.clear();
}
