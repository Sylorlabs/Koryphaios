import { describe, expect, test } from 'bun:test';
import {
  DATE_RANGE_PRESETS,
  FORWARD_SPANS,
  DAY_MS,
  addDays,
  endOfDayExclusive,
  formatRangeLabel,
  monthGrid,
  normalizeRange,
  rangeContains,
  rangeDayCount,
  resolvePreset,
  startOfDay,
} from './date-range';

const NOW = new Date(2026, 3, 19, 15, 30).getTime(); // Apr 19 2026, 3:30pm local

describe('date-range presets', () => {
  test('day boundaries are local midnight to next midnight', () => {
    expect(startOfDay(NOW)).toBe(new Date(2026, 3, 19).getTime());
    expect(endOfDayExclusive(NOW)).toBe(new Date(2026, 3, 20).getTime());
  });

  test('trailing presets end after today and cover exactly N days', () => {
    const preset = DATE_RANGE_PRESETS.find((p) => p.id === '30d')!;
    const range = resolvePreset(preset, NOW);
    expect(range.endTs).toBe(endOfDayExclusive(NOW));
    expect(rangeDayCount(range)).toBe(30);
    expect(range.startTs).toBe(addDays(endOfDayExclusive(NOW), -30));
  });

  test('forward spans start at the picked day and run N days', () => {
    const span = FORWARD_SPANS.find((s) => s.id === 'f30')!;
    const start = new Date(2026, 0, 15).getTime();
    const range = resolvePreset(
      { id: span.id, label: span.label, forwardDays: span.days },
      NOW,
      start,
    );
    expect(range.startTs).toBe(startOfDay(start));
    expect(rangeDayCount(range)).toBe(30);
    expect(rangeContains(range, addDays(start, 29))).toBe(true);
    expect(rangeContains(range, addDays(start, 30))).toBe(false);
  });

  test('calendar-aligned presets snap to month and year starts', () => {
    const mtd = resolvePreset(DATE_RANGE_PRESETS.find((p) => p.id === 'mtd')!, NOW);
    expect(mtd.startTs).toBe(new Date(2026, 3, 1).getTime());

    const lastMonth = resolvePreset(
      DATE_RANGE_PRESETS.find((p) => p.id === 'last-month')!,
      NOW,
    );
    expect(lastMonth.startTs).toBe(new Date(2026, 2, 1).getTime());
    expect(lastMonth.endTs).toBe(new Date(2026, 3, 1).getTime());

    const ytd = resolvePreset(DATE_RANGE_PRESETS.find((p) => p.id === 'ytd')!, NOW);
    expect(ytd.startTs).toBe(new Date(2026, 0, 1).getTime());
  });

  test('all time starts at the epoch', () => {
    const all = resolvePreset(DATE_RANGE_PRESETS.find((p) => p.id === 'all')!, NOW);
    expect(all.startTs).toBe(0);
    expect(formatRangeLabel(all)).toBe('All time');
  });

  test('a two-click selection normalizes regardless of click order', () => {
    const later = new Date(2026, 4, 5).getTime();
    const earlier = new Date(2026, 3, 6).getTime();
    expect(normalizeRange(later, earlier)).toEqual(normalizeRange(earlier, later));
    expect(normalizeRange(later, earlier).startTs).toBe(earlier);
    expect(rangeDayCount(normalizeRange(later, earlier))).toBe(30);
  });

  test('month grid is a stable 42 cells with in-month flags', () => {
    const cells = monthGrid(2026, 1); // February 2026
    expect(cells).toHaveLength(42);
    expect(cells.filter((c) => c.inMonth)).toHaveLength(28);
    expect(cells[0].ts % DAY_MS).toBeGreaterThanOrEqual(0);
  });

  test('label collapses a single day and spans multiple days', () => {
    const day = { startTs: new Date(2026, 3, 19).getTime(), endTs: new Date(2026, 3, 20).getTime() };
    expect(formatRangeLabel(day)).toBe('Apr 19, 2026');
    const span = { startTs: day.startTs, endTs: new Date(2026, 4, 5).getTime() };
    expect(formatRangeLabel(span)).toBe('Apr 19, 2026 to May 4, 2026');
  });
});
