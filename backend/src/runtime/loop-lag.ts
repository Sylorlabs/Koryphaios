// Event-loop lag monitoring — the direct measurement of the only resource
// every lane, request and stream share. A backend that wedges for seconds at
// a time (a synchronous spawn, a big SQLite transaction, a multi-hundred-MB
// JSON encode) is invisible in lane health because the lanes themselves never
// get to run; the lag histogram is the evidence that survives the wedge: the
// delay is recorded by the runtime while the loop is blocked and read out
// when it unblocks.
//
// Windows: a lane snapshots and resets the histogram every WINDOW_MS. The
// health endpoint reports the last completed window plus the worst window
// ever seen, so a one-off 30-second stall at 3am is still visible in the
// morning instead of being averaged away.

import { freemem, loadavg } from 'node:os';
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import { serverLog } from '../logger';
import { activitySince } from './activity';
import { laneInterval, type LaneTimer } from './lanes';

const WINDOW_MS = 10_000;
const NS_PER_MS = 1e6;
/** A single delay this long is written to the log with what explains it. */
const STALL_LOG_MS = 2_000;

export interface LoopLagWindow {
  /** End time of the window these stats cover (epoch ms). */
  endedAt: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

export interface LoopLagReport {
  /** Most recent completed window, or null before the first snapshot. */
  current: LoopLagWindow | null;
  /** The worst single-tick delay seen in any completed window since start. */
  worst: { maxMs: number; endedAt: number } | null;
}

let histogram: IntervalHistogram | null = null;
let timer: LaneTimer | null = null;
let lastWindow: LoopLagWindow | null = null;
let worstWindow: { maxMs: number; endedAt: number } | null = null;
let usageAtWindowStart = readUsage();

function readUsage(): { at: number; cpuMs: number; majorPageFaults: number } {
  const usage = process.resourceUsage();
  return {
    at: Date.now(),
    cpuMs: (usage.userCPUTime + usage.systemCPUTime) / 1_000,
    majorPageFaults: usage.majorPageFault,
  };
}

/**
 * What a stall looked like. CPU time near the blocked time means JavaScript was
 * busy; little CPU with many major page faults means memory was swapped out;
 * little of both means the loop sat in a blocking call or a lock.
 */
export function describeStall(
  blockedMs: number,
  before: { at: number; cpuMs: number; majorPageFaults: number },
  after: { at: number; cpuMs: number; majorPageFaults: number },
) {
  return {
    blockedMs: Math.round(blockedMs),
    windowMs: after.at - before.at,
    cpuMsInWindow: Math.round(after.cpuMs - before.cpuMs),
    majorPageFaultsInWindow: after.majorPageFaults - before.majorPageFaults,
    loadAverage: Math.round((loadavg()[0] ?? 0) * 100) / 100,
    freeMemoryMb: Math.round(freemem() / 2 ** 20),
  };
}

function toMs(ns: number): number {
  return Math.round((ns / NS_PER_MS) * 100) / 100;
}

function snapshotWindow(): void {
  if (!histogram) return;
  const endedAt = Date.now();
  // A histogram with no events (impossible in practice — the lane tick itself
  // is loop delay) reads as zeros, which is the truthful answer anyway.
  const window: LoopLagWindow = {
    endedAt,
    meanMs: toMs(histogram.mean),
    p50Ms: toMs(histogram.percentile(50)),
    p95Ms: toMs(histogram.percentile(95)),
    p99Ms: toMs(histogram.percentile(99)),
    maxMs: toMs(histogram.max),
  };
  histogram.reset();
  lastWindow = window;
  const usage = readUsage();
  if (window.maxMs >= STALL_LOG_MS) {
    serverLog.warn(
      {
        ...describeStall(window.maxMs, usageAtWindowStart, usage),
        activity: activitySince(usageAtWindowStart.at),
      },
      'Event loop stalled',
    );
  }
  usageAtWindowStart = usage;
  if (!worstWindow || window.maxMs > worstWindow.maxMs) {
    worstWindow = { maxMs: window.maxMs, endedAt };
  }
}

/** Start the monitor. Idempotent; safe to call from server bootstrap only —
 *  the histogram is process-global and tests that never start it simply read
 *  empty windows. */
export function startLoopLagMonitor(): void {
  if (timer) return;
  if (!histogram) {
    try {
      histogram = monitorEventLoopDelay({ resolution: 20 });
      histogram.enable();
    } catch {
      // A runtime without perf_hooks histogram support degrades to no data,
      // never to a startup failure.
      histogram = null;
      return;
    }
  }
  usageAtWindowStart = readUsage();
  timer = laneInterval('runtime.loop-lag', WINDOW_MS, snapshotWindow);
}

export function getLoopLagReport(): LoopLagReport {
  return { current: lastWindow, worst: worstWindow };
}

/** Test seam. */
export function stopLoopLagMonitor(): void {
  timer?.stop();
  timer = null;
  histogram?.disable();
  histogram = null;
  lastWindow = null;
  worstWindow = null;
}
