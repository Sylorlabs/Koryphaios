import { describe, expect, test } from 'bun:test';

import {
  advanceCompactionProgress,
  bandProgress,
  COMPACTION_PROGRESS_CEILING,
  COMPACTION_PROGRESS_MAX_STEP,
  CompactionProgressTracker,
  expectedCompactionOutputTokens,
  summarizerCallProgress,
} from '../compaction-progress';

describe('expectedCompactionOutputTokens', () => {
  test('bounds the estimate and scales with input', () => {
    expect(expectedCompactionOutputTokens(100)).toBe(1_200);
    expect(expectedCompactionOutputTokens(50_000)).toBe(4_000);
    expect(expectedCompactionOutputTokens(1_000_000)).toBe(8_192);
    expect(expectedCompactionOutputTokens(0)).toBeGreaterThan(0);
  });
});

describe('summarizerCallProgress', () => {
  test('starts at zero before any output or elapsed time', () => {
    expect(summarizerCallProgress(0, 4_000, 0)).toBe(0);
  });

  test('is driven by measured output when output is flowing', () => {
    // Half of the expected 16,000 characters streamed.
    expect(summarizerCallProgress(8_000, 4_000, 0)).toBeCloseTo(0.5, 5);
  });

  test('saturates at 1 but never exceeds it when output overshoots', () => {
    expect(summarizerCallProgress(100_000, 4_000, 0)).toBe(1);
  });

  test('silent-gap estimate eases toward a cap below completion', () => {
    const early = summarizerCallProgress(0, 4_000, 2_000);
    const late = summarizerCallProgress(0, 4_000, 120_000);
    expect(early).toBeGreaterThan(0);
    expect(late).toBeGreaterThan(early);
    expect(late).toBeLessThanOrEqual(0.92);
  });

  test('never decreases as output grows at fixed elapsed time', () => {
    let previous = -1;
    for (let chars = 0; chars <= 20_000; chars += 500) {
      const value = summarizerCallProgress(chars, 4_000, 5_000);
      expect(value).toBeGreaterThanOrEqual(previous);
      previous = value;
    }
  });
});

describe('bandProgress', () => {
  test('maps ratios into the summarizing band without touching 100', () => {
    expect(bandProgress([10, 72], 0)).toBe(10);
    expect(bandProgress([10, 72], 1)).toBe(72);
    expect(bandProgress([10, 72], 0.5)).toBe(41);
    expect(bandProgress([10, 72], 99)).toBeLessThanOrEqual(72);
  });
});

describe('advanceCompactionProgress', () => {
  test('never decreases', () => {
    expect(advanceCompactionProgress(50, 10)).toBe(50);
    expect(advanceCompactionProgress(50, 0)).toBe(50);
  });

  test('never jumps more than the max step toward a far target', () => {
    expect(advanceCompactionProgress(10, 72)).toBe(10 + COMPACTION_PROGRESS_MAX_STEP);
    expect(COMPACTION_PROGRESS_MAX_STEP).toBeGreaterThan(0);
    expect(COMPACTION_PROGRESS_MAX_STEP).toBeLessThanOrEqual(5);
  });

  test('reaches a near target in full', () => {
    expect(advanceCompactionProgress(10, 13)).toBe(13);
  });

  test('never reports 100 unless terminal', () => {
    expect(advanceCompactionProgress(96, 100)).toBeLessThanOrEqual(COMPACTION_PROGRESS_CEILING);
    expect(advanceCompactionProgress(96, 100, undefined, true)).toBe(100);
  });

  test('clamps invalid input', () => {
    expect(advanceCompactionProgress(Number.NaN, Number.NaN)).toBe(0);
  });
});

describe('CompactionProgressTracker', () => {
  test('climbs steadily from near zero by at most the max step', () => {
    const tracker = new CompactionProgressTracker();
    let previous = 0;
    for (let ratio = 0; ratio <= 1.001; ratio += 0.1) {
      const value = tracker.reportRatio(ratio);
      expect(value).toBeGreaterThanOrEqual(previous);
      expect(value - previous).toBeLessThanOrEqual(COMPACTION_PROGRESS_MAX_STEP);
      previous = value;
    }
    expect(previous).toBeLessThan(100);
  });

  test('stays monotonic across a retry-style ratio reset', () => {
    const tracker = new CompactionProgressTracker();
    tracker.reportRatio(0.8);
    const afterReset = tracker.reportRatio(0);
    expect(afterReset).toBe(tracker.value);
    expect(afterReset).toBeGreaterThanOrEqual(0);
    // A reset can never lower the reported value; later ratios only climb.
    tracker.reportRatio(0.1);
    expect(tracker.value).toBeGreaterThanOrEqual(afterReset);
  });
});
