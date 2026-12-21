import type { UsageDateRange } from './usage-analytics';

export const HOUR_MS = 60 * 60 * 1_000;
export const DAY_MS = 24 * HOUR_MS;

/** One preset entry in the calendar's rail. `anchorDays` makes it "from a date". */
export interface DateRangePreset {
  id: string;
  label: string;
  /** Short hint rendered on the right of the row, e.g. `MTD`. */
  hint?: string;
  /** Span in days ending today, when the preset is anchored on now. */
  trailingDays?: number;
  /** Span in days starting at the range start, when anchored on a picked day. */
  forwardDays?: number;
  /** Calendar-aligned preset resolved against `now`. */
  align?: 'today' | 'yesterday' | 'this-month' | 'last-month' | 'this-year' | 'all-time';
}

export const DATE_RANGE_PRESETS: DateRangePreset[] = [
  { id: 'today', label: 'Today', align: 'today' },
  { id: 'yesterday', label: 'Yesterday', align: 'yesterday' },
  { id: '7d', label: 'Last 7 days', trailingDays: 7 },
  { id: '30d', label: 'Last 30 days', trailingDays: 30 },
  { id: 'mtd', label: 'This month', hint: 'MTD', align: 'this-month' },
  { id: 'last-month', label: 'Last month', align: 'last-month' },
  { id: '90d', label: 'Last 90 days', trailingDays: 90 },
  { id: 'ytd', label: 'This year', hint: 'YTD', align: 'this-year' },
  { id: 'all', label: 'All time', align: 'all-time' },
];

/** "From a date" presets: pick a start, then a fixed span forward. */
export const FORWARD_SPANS: Array<{ id: string; label: string; days: number }> = [
  { id: 'f7', label: '7 days from start', days: 7 },
  { id: 'f30', label: '30 days from start', days: 30 },
  { id: 'f90', label: '90 days from start', days: 90 },
];

/** Local midnight of the day containing `ts`. */
export function startOfDay(ts: number): number {
  const date = new Date(ts);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** The exclusive end of the day containing `ts`, i.e. next local midnight. */
export function endOfDayExclusive(ts: number): number {
  const date = new Date(ts);
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() + 1);
  return date.getTime();
}

export function addDays(ts: number, days: number): number {
  const date = new Date(ts);
  date.setDate(date.getDate() + days);
  return date.getTime();
}

/**
 * Resolves a preset to a concrete range. `start` anchors the "from a date"
 * presets and trailing presets that the caller wants measured backwards from a
 * chosen day instead of today.
 */
export function resolvePreset(
  preset: DateRangePreset,
  now: number = Date.now(),
  start?: number,
): UsageDateRange {
  const today = startOfDay(now);
  if (preset.trailingDays) {
    const anchorEnd = endOfDayExclusive(start ?? today);
    return { startTs: addDays(anchorEnd, -preset.trailingDays), endTs: anchorEnd };
  }
  if (preset.forwardDays) {
    const anchorStart = startOfDay(start ?? today);
    return { startTs: anchorStart, endTs: addDays(anchorStart, preset.forwardDays) };
  }
  switch (preset.align) {
    case 'today':
      return { startTs: today, endTs: endOfDayExclusive(today) };
    case 'yesterday': {
      const yesterday = addDays(today, -1);
      return { startTs: yesterday, endTs: endOfDayExclusive(yesterday) };
    }
    case 'this-month': {
      const first = new Date(now);
      first.setDate(1);
      first.setHours(0, 0, 0, 0);
      return { startTs: first.getTime(), endTs: endOfDayExclusive(now) };
    }
    case 'last-month': {
      const first = new Date(now);
      first.setDate(1);
      first.setHours(0, 0, 0, 0);
      const lastMonthStart = new Date(first);
      lastMonthStart.setMonth(lastMonthStart.getMonth() - 1);
      return { startTs: lastMonthStart.getTime(), endTs: first.getTime() };
    }
    case 'this-year': {
      const first = new Date(now);
      first.setMonth(0, 1);
      first.setHours(0, 0, 0, 0);
      return { startTs: first.getTime(), endTs: endOfDayExclusive(now) };
    }
    case 'all-time':
    default:
      return { startTs: 0, endTs: endOfDayExclusive(now) };
  }
}

/** Whole days covered by a range, inclusive of both ends. */
export function rangeDayCount(range: UsageDateRange): number {
  return Math.max(1, Math.round((range.endTs - range.startTs) / DAY_MS));
}

/** Normalizes a two-click selection so start is always the earlier day. */
export function normalizeRange(a: number, b: number): UsageDateRange {
  const startTs = startOfDay(Math.min(a, b));
  const endTs = endOfDayExclusive(Math.max(a, b));
  return { startTs, endTs };
}

export function rangeContains(range: UsageDateRange, ts: number): boolean {
  return ts >= range.startTs && ts < range.endTs;
}

export interface MonthCell {
  ts: number;
  day: number;
  inMonth: boolean;
}

/** Six-week grid for a month, Sunday-first, so every month has equal height. */
export function monthGrid(year: number, month: number): MonthCell[] {
  const first = new Date(year, month, 1);
  const gridStart = addDays(first.getTime(), -first.getDay());
  const cells: MonthCell[] = [];
  for (let index = 0; index < 42; index += 1) {
    const date = new Date(gridStart);
    date.setDate(date.getDate() + index);
    cells.push({
      ts: date.getTime(),
      day: date.getDate(),
      inMonth: date.getMonth() === month,
    });
  }
  return cells;
}

export function formatRangeLabel(
  range: UsageDateRange,
  options: { allTimeLabel?: string } = {},
): string {
  if (range.startTs <= 0) return options.allTimeLabel ?? 'All time';
  const fmt = new Intl.DateTimeFormat(undefined, {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
  const start = fmt.format(new Date(range.startTs));
  const end = fmt.format(new Date(range.endTs - 1));
  return start === end ? start : `${start} to ${end}`;
}

export function formatShortDay(ts: number): string {
  return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(
    new Date(ts),
  );
}
