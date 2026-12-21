import { afterEach, describe, expect, test } from 'bun:test';
import {
  activeElapsedMs,
  formatStallDuration,
  getHostClockReport,
  recordHostStallForTests,
  stallCompensationNote,
  stalledMsSince,
  stopHostClock,
} from './host-clock';

afterEach(() => {
  stopHostClock();
});

describe('host stall clock', () => {
  test('subtracts frozen time from a deadline clock', () => {
    const now = Date.now();
    // 20 s of wall time, 6 s of which the process did not run.
    recordHostStallForTests({ startedAt: now - 10_000, endedAt: now - 4_000, blockedMs: 6_000 });
    expect(stalledMsSince(now - 20_000, now)).toBe(6_000);
    expect(activeElapsedMs(now - 20_000, now)).toBe(14_000);
  });

  test('ignores a stall outside the window', () => {
    const now = Date.now();
    recordHostStallForTests({ startedAt: now - 60_000, endedAt: now - 40_000, blockedMs: 20_000 });
    expect(stalledMsSince(now - 10_000, now)).toBe(0);
    expect(activeElapsedMs(now - 10_000, now)).toBe(10_000);
  });

  test('names the real cause once a stall is long enough to matter', () => {
    const now = Date.now();
    recordHostStallForTests({ startedAt: now - 30_000, endedAt: now - 5_000, blockedMs: 25_000 });
    const note = stallCompensationNote(now - 60_000, now);
    expect(note).toContain('did not run for 25 seconds');
    expect(note).toContain('memory');
  });

  test('stays silent for a gap that is only jitter', () => {
    // Sub-threshold gaps are never recorded, so nothing is subtracted and no
    // error message gains a cause it cannot prove.
    const now = Date.now();
    expect(stallCompensationNote(now - 10_000, now)).toBe('');
    expect(activeElapsedMs(now - 10_000, now)).toBe(10_000);
    // A recorded stall smaller than the note threshold is compensated but not
    // blamed in the message.
    recordHostStallForTests({ startedAt: now - 2_000, endedAt: now - 500, blockedMs: 1_500 });
    expect(stallCompensationNote(now - 10_000, now)).toBe('');
    expect(activeElapsedMs(now - 10_000, now)).toBe(8_500);
  });

  test('reports the newest stall for the health endpoint', () => {
    const now = Date.now();
    recordHostStallForTests({ startedAt: now - 90_000, endedAt: now - 80_000, blockedMs: 10_000 });
    recordHostStallForTests({ startedAt: now - 30_000, endedAt: now - 25_000, blockedMs: 5_000 });
    const report = getHostClockReport(now);
    expect(report.lastStall?.blockedMs).toBe(5_000);
    expect(report.stalls.length).toBe(2);
    expect(report.totalBlockedMs).toBe(15_000);
    expect(report.stalledNow).toBe(false);
  });

  test('formats durations the way an error message reads', () => {
    expect(formatStallDuration(1_000)).toBe('1 second');
    expect(formatStallDuration(48_000)).toBe('48 seconds');
    expect(formatStallDuration(60_000)).toBe('1 minute');
    expect(formatStallDuration(65_000)).toBe('1 minute 5 seconds');
    expect(formatStallDuration(780_000)).toBe('13 minutes');
    expect(formatStallDuration(3_900_000)).toBe('1 hour 5 minutes');
  });
});
