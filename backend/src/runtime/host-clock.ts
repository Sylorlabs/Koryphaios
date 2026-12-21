// Host stall clock.
//
// A backend can be slow for two very different reasons: its work is heavy, or
// it did not run at all. On a Mac under memory pressure the process can lose
// the CPU for seconds to minutes while the rest of the machine swaps; on
// resume, every timer has expired and every deadline the backend measures with
// a wall clock has already passed. That looked like "the provider kept
// interrupting the request" and cost real Freebuff turns, when the truth was
// "this backend did not execute for 13 minutes".
//
// The heartbeat lane is the evidence: one tick per second records the current
// time. A gap between ticks larger than STALL_MIN_MS is time the whole process
// spent not running, measured by the runtime itself and therefore available the
// instant the loop resumes — no histogram window has to close first.
//
// Two consumers exist:
//   - deadlines that must not be spent while the process is frozen use
//     `activeElapsedMs()` (wall time minus stall time), and
//   - error messages ask `stallCompensationNote()` so a failed turn names the
//     host stall instead of blaming the provider.
//
// This is diagnostics and compensation only. It never changes lane health or
// the compatibility verdict.

import { laneInterval, type LaneTimer } from './lanes';
import { serverLog } from '../logger';

/** A tick gap at or above this is the process not running, not jitter. */
const STALL_MIN_MS = 3_000;
const HEARTBEAT_MS = 1_000;
/** Newest evidence is what matters; the ring is bounded. */
const MAX_STALLS = 20;

export interface HostStall {
  /** When the process last ran before the gap. */
  startedAt: number;
  /** When it ran again. */
  endedAt: number;
  /** Wall time inside the gap. */
  blockedMs: number;
}

let timer: LaneTimer | null = null;
let lastBeatAt = Date.now();
let startedAt = Date.now();
let stalls: HostStall[] = [];
let totalBlockedMs = 0;

function recordStall(stall: HostStall): void {
  stalls.push(stall);
  if (stalls.length > MAX_STALLS) stalls = stalls.slice(-MAX_STALLS);
  totalBlockedMs += stall.blockedMs;
  serverLog.warn(
    {
      blockedMs: stall.blockedMs,
      from: new Date(stall.startedAt).toISOString(),
      to: new Date(stall.endedAt).toISOString(),
    },
    'Backend did not run (host stall) — deadlines that elapsed here were not spent working',
  );
}

function heartbeat(): void {
  const now = Date.now();
  const previous = lastBeatAt;
  lastBeatAt = now;
  const gap = now - previous;
  if (gap >= STALL_MIN_MS) recordStall({ startedAt: previous, endedAt: now, blockedMs: gap });
}

/** Start the 1 s heartbeat. Idempotent; bootstrap only. */
export function startHostClock(): void {
  if (timer) return;
  startedAt = Date.now();
  lastBeatAt = startedAt;
  timer = laneInterval('runtime.host-heartbeat', HEARTBEAT_MS, heartbeat);
}

/** Test seam / shutdown. */
export function stopHostClock(): void {
  timer?.stop();
  timer = null;
  stalls = [];
  totalBlockedMs = 0;
  lastBeatAt = Date.now();
  startedAt = Date.now();
}

/** Newest stall, or null when the process has never been frozen. */
export function lastHostStall(): HostStall | null {
  return stalls.at(-1) ?? null;
}

/** Every recorded stall in this process lifetime, oldest first. */
export function hostStalls(): HostStall[] {
  return [...stalls];
}

export function hostStallTotalMs(): number {
  return totalBlockedMs;
}

/** Process start of the clock (used to bound "recent" questions). */
export function hostClockStartedAt(): number {
  return startedAt;
}

/**
 * Wall time since `since` that the process actually ran. Deadlines measured
 * with this are not spent while the host has the process frozen.
 */
export function activeElapsedMs(since: number, now: number = Date.now()): number {
  const wall = Math.max(0, now - since);
  return Math.max(0, wall - stalledMsSince(since, now));
}

/** Stall time overlapping the window [since, now]. */
export function stalledMsSince(since: number, now: number = Date.now()): number {
  let total = 0;
  for (const stall of stalls) {
    const from = Math.max(since, stall.startedAt);
    const to = Math.min(now, stall.endedAt);
    if (to > from) total += to - from;
  }
  // A gap that is still open — the loop just resumed, the next heartbeat has
  // not run yet — counts too. Without this, the first pass after a freeze could
  // still see a spent deadline. Once the beat lands the stall is recorded and
  // this branch falls silent, so there is no double count.
  // Only a running clock can describe an open gap: before the heartbeat starts
  // (tests, tooling) "no beat yet" must never be read as a freeze.
  const openFrom = Math.max(since, lastBeatAt);
  if (timer !== null && now - lastBeatAt >= STALL_MIN_MS && now > openFrom)
    total += now - openFrom;
  return total;
}

/** The stall that overlapped [since, now] most, if one did. */
export function hostStallOverlapping(since: number, now: number = Date.now()): HostStall | null {
  let best: HostStall | null = null;
  let bestOverlap = 0;
  for (const stall of stalls) {
    const overlap = Math.min(now, stall.endedAt) - Math.max(since, stall.startedAt);
    if (overlap > bestOverlap) {
      best = stall;
      bestOverlap = overlap;
    }
  }
  return best;
}

/** "13 minutes", "1 minute 5 seconds", "48 seconds". */
export function formatStallDuration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  if (minutes < 60) {
    const minuteLabel = `${minutes} minute${minutes === 1 ? '' : 's'}`;
    return rest === 0 ? minuteLabel : `${minuteLabel} ${rest} seconds`;
  }
  const hours = Math.floor(minutes / 60);
  return `${hours} hour${hours === 1 ? '' : 's'} ${minutes % 60} minutes`;
}

/**
 * A sentence for an error message, or '' when no stall overlapped the window.
 * Callers append it so the user learns the real cause instead of a guess about
 * the provider.
 */
export function stallCompensationNote(since: number, now: number = Date.now()): string {
  const stalled = stalledMsSince(since, now);
  if (stalled < STALL_MIN_MS) return '';
  return `This backend did not run for ${formatStallDuration(stalled)} during this turn: the Mac was short of memory, so the process was frozen and its timers expired. Close other apps, then retry.`;
}

export interface HostClockReport {
  /** The newest stall, for the health endpoint and the UI. */
  lastStall: HostStall | null;
  /** Stalls recorded in this process lifetime (bounded, oldest first). */
  stalls: HostStall[];
  totalBlockedMs: number;
  /** True while a stall is being lived through (the tick is late). */
  stalledNow: boolean;
}

/** Test seam: insert a stall exactly as the heartbeat would have recorded it. */
export function recordHostStallForTests(stall: HostStall): void {
  recordStall(stall);
}

export function getHostClockReport(now: number = Date.now()): HostClockReport {
  return {
    lastStall: lastHostStall(),
    stalls: hostStalls(),
    totalBlockedMs,
    stalledNow: now - lastBeatAt >= STALL_MIN_MS,
  };
}
