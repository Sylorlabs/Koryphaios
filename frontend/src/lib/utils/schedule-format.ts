// Human labels for the schedules the backend's monitor service stores.
// Shapes mirror backend/src/kory/services/monitor-schedule.ts and the row the
// GET /api/schedules route serializes.

export type ScheduleSpec =
  | { kind: 'interval'; intervalMs: number }
  | { kind: 'daily'; time: string; weekdays?: number[] }
  | { kind: 'cron'; expression: string }
  | { kind: 'once'; at: number };

export type ScheduleTarget = 'same_chat' | 'new_chat';
export type ScheduleStatus = 'active' | 'cancelled' | 'completed';

export interface ScheduleRow {
  id: string;
  sessionId: string;
  target: ScheduleTarget;
  schedule: ScheduleSpec;
  prompt: string;
  status: ScheduleStatus;
  nextRunAt: number;
  lastRunAt: number | null;
  lastChatId: string | null;
  runCount: number;
  createdAt: number;
  /** Consecutive fatal-configuration strikes; the backend cancels at the cap. */
  consecutiveFailures: number;
  /** Why the most recent strike (or the auto-cancellation) happened. */
  lastError: string | null;
}

const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** The user-facing kind: a daily schedule restricted to Mon–Fri reads "Weekdays". */
export function scheduleKindLabel(schedule: ScheduleSpec): string {
  switch (schedule.kind) {
    case 'interval':
      return 'Interval';
    case 'daily': {
      const days = normalizedWeekdays(schedule.weekdays);
      if (!days) return 'Daily';
      return isMondayToFriday(days) ? 'Weekdays' : 'Weekly';
    }
    case 'cron':
      return 'Cron';
    case 'once':
      return 'Once';
  }
}

function normalizedWeekdays(days: number[] | undefined): number[] | null {
  if (!days || days.length === 0) return null;
  const unique = [...new Set(days.filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))];
  unique.sort((a, b) => a - b);
  return unique.length === 0 || unique.length === 7 ? null : unique;
}

function isMondayToFriday(days: number[]): boolean {
  return days.length === 5 && days.every((day, index) => day === index + 1);
}

export function formatInterval(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return 'an interval';
  const units: Array<[number, string]> = [
    [86_400_000, 'day'],
    [3_600_000, 'hour'],
    [60_000, 'minute'],
    [1_000, 'second'],
  ];
  for (const [size, name] of units) {
    if (ms >= size && ms % size === 0) {
      const count = ms / size;
      return count === 1 ? name : `${count} ${name}s`;
    }
  }
  const minutes = Math.round(ms / 60_000);
  if (minutes >= 1) return minutes === 1 ? 'minute' : `${minutes} minutes`;
  return `${Math.max(1, Math.round(ms / 1000))} seconds`;
}

/** Local clock time "09:00" rendered in the reader's locale. */
function clockLabel(time: string): string {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!match) return time;
  const date = new Date(2000, 0, 1, Number(match[1]), Number(match[2]));
  return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/** One line describing when the schedule fires. */
export function scheduleCadenceLabel(schedule: ScheduleSpec): string {
  switch (schedule.kind) {
    case 'interval':
      return `Every ${formatInterval(schedule.intervalMs)}`;
    case 'daily': {
      const days = normalizedWeekdays(schedule.weekdays);
      const at = clockLabel(schedule.time);
      if (!days) return `Every day at ${at}`;
      if (isMondayToFriday(days)) return `Weekdays at ${at}`;
      return `${days.map((day) => WEEKDAY_NAMES[day]).join(', ')} at ${at}`;
    }
    case 'cron':
      return `Cron ${schedule.expression}`;
    case 'once':
      return `Once at ${formatScheduleTime(schedule.at)}`;
  }
}

export function scheduleTargetLabel(target: ScheduleTarget): string {
  return target === 'new_chat' ? 'New chat each run' : 'This chat';
}

export function formatScheduleTime(at: number, now = Date.now()): string {
  const date = new Date(at);
  const today = new Date(now);
  const sameDay =
    date.getFullYear() === today.getFullYear() &&
    date.getMonth() === today.getMonth() &&
    date.getDate() === today.getDate();
  const time = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (sameDay) return time;
  return `${date.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
}

/** Validate a wire row; malformed rows are dropped rather than half-rendered. */
export function parseScheduleRow(value: unknown): ScheduleRow | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  const schedule = row.schedule as ScheduleSpec | undefined;
  if (typeof row.id !== 'string' || typeof row.sessionId !== 'string') return null;
  if (!schedule || typeof schedule !== 'object') return null;
  if (!['interval', 'daily', 'cron', 'once'].includes((schedule as { kind?: string }).kind ?? '')) {
    return null;
  }
  const status: ScheduleStatus =
    row.status === 'cancelled' || row.status === 'completed' ? row.status : 'active';
  return {
    id: row.id,
    sessionId: row.sessionId,
    target: row.target === 'new_chat' ? 'new_chat' : 'same_chat',
    schedule,
    prompt: typeof row.prompt === 'string' ? row.prompt : '',
    status,
    nextRunAt: typeof row.nextRunAt === 'number' ? row.nextRunAt : 0,
    lastRunAt: typeof row.lastRunAt === 'number' ? row.lastRunAt : null,
    lastChatId: typeof row.lastChatId === 'string' ? row.lastChatId : null,
    runCount: typeof row.runCount === 'number' ? row.runCount : 0,
    createdAt: typeof row.createdAt === 'number' ? row.createdAt : 0,
    consecutiveFailures: typeof row.consecutiveFailures === 'number' ? row.consecutiveFailures : 0,
    lastError: typeof row.lastError === 'string' ? row.lastError : null,
  };
}
