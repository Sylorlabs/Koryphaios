import { describe, expect, it } from 'vitest';
import {
  formatCheckpointTimestamp,
  formatCheckpointTimestampFull,
} from './checkpoint-timestamp';

// Fixed local "now": Nov 30, 2026, 15:14 local time. Using the local
// Date constructor keeps expectations timezone-independent.
const NOW = new Date(2026, 10, 30, 15, 14).getTime();
const at = (y: number, m: number, d: number, h = 15, min = 14) =>
  new Date(y, m, d, h, min).getTime();

describe('formatCheckpointTimestamp', () => {
  it('shows time only for the same local calendar day', () => {
    const label = formatCheckpointTimestamp(at(2026, 10, 30, 12, 5), NOW);
    expect(label).not.toContain('Nov');
    expect(label).not.toContain('30');
    expect(label).not.toContain('2026');
    expect(label).toMatch(/\d{1,2}:\d{2}/);
    // 1–3 hours ago still same day
    expect(formatCheckpointTimestamp(at(2026, 10, 30, 13, 14), NOW)).not.toContain('Nov');
  });

  it('shows month + day + time (no year) for a different day in the same year', () => {
    const yesterday = formatCheckpointTimestamp(at(2026, 10, 29), NOW);
    expect(yesterday).toContain('Nov');
    expect(yesterday).toContain('29');
    expect(yesterday).not.toContain('2026');
    expect(yesterday).toMatch(/\d{1,2}:\d{2}/);

    const jan = formatCheckpointTimestamp(at(2026, 0, 5, 9, 30), NOW);
    expect(jan).toContain('Jan');
    expect(jan).toContain('5');
    expect(jan).not.toContain('2026');
  });

  it('shows month + day + year + time for a different calendar year', () => {
    const lastYear = formatCheckpointTimestamp(at(2025, 10, 29), NOW);
    expect(lastYear).toContain('Nov');
    expect(lastYear).toContain('29');
    expect(lastYear).toContain('2025');
    expect(lastYear).toMatch(/\d{1,2}:\d{2}/);

    // Dec 31 of previous year vs Jan 1 now is still a different year.
    const newYears = formatCheckpointTimestamp(at(2025, 11, 31, 23, 59), at(2026, 0, 1, 0, 1));
    expect(newYears).toContain('2025');
    expect(newYears).toContain('Dec');
  });

  it('treats the local calendar year boundary correctly (future dates too)', () => {
    // Tomorrow next year: different year -> include year, no crash.
    const label = formatCheckpointTimestamp(at(2027, 0, 1, 9, 0), at(2026, 11, 31, 12, 0));
    expect(label).toContain('2027');
  });

  it('returns empty string for invalid/missing timestamps', () => {
    expect(formatCheckpointTimestamp(0, NOW)).toBe('');
    expect(formatCheckpointTimestamp(-1, NOW)).toBe('');
    expect(formatCheckpointTimestamp(Number.NaN, NOW)).toBe('');
    expect(formatCheckpointTimestamp(Number.POSITIVE_INFINITY, NOW)).toBe('');
    expect(formatCheckpointTimestamp(null, NOW)).toBe('');
    expect(formatCheckpointTimestamp(undefined, NOW)).toBe('');
  });

  it('falls back to time only when the date part cannot be formatted (never throws)', () => {
    // A valid timestamp with a bogus `now` still renders (uses Date.now() then).
    const label = formatCheckpointTimestamp(at(2026, 10, 30, 12, 0), Number.NaN);
    expect(label).toMatch(/\d{1,2}:\d{2}/);
  });
});

describe('formatCheckpointTimestampFull', () => {
  it('always includes month, day, year and time', () => {
    const label = formatCheckpointTimestampFull(at(2026, 10, 30, 12, 5));
    expect(label).toContain('Nov');
    expect(label).toContain('30');
    expect(label).toContain('2026');
    expect(label).toMatch(/\d{1,2}:\d{2}/);
  });

  it('returns empty for invalid timestamps', () => {
    expect(formatCheckpointTimestampFull(0)).toBe('');
    expect(formatCheckpointTimestampFull(null)).toBe('');
    expect(formatCheckpointTimestampFull(undefined)).toBe('');
    expect(formatCheckpointTimestampFull(Number.NaN)).toBe('');
  });
});
