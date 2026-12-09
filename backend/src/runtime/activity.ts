// What the event loop was working on. A stall log without this only says the
// loop blocked; with it, the log names the lanes, requests and jobs that were
// open across the blocked window. Labels are static duty names or route
// patterns, never ids or user input.

interface Activity {
  label: string;
  startedAt: number;
  endedAt?: number;
}

const open = new Set<Activity>();
const recent: Activity[] = [];
const RECENT_LIMIT = 64;
/** Finished work shorter than this cannot explain a logged stall. */
const RECENT_MIN_MS = 250;

export function beginActivity(label: string): () => void {
  const activity: Activity = { label, startedAt: Date.now() };
  open.add(activity);
  return () => {
    if (!open.delete(activity)) return;
    activity.endedAt = Date.now();
    if (activity.endedAt - activity.startedAt < RECENT_MIN_MS) return;
    recent.push(activity);
    if (recent.length > RECENT_LIMIT) recent.shift();
  };
}

/** Request path with id-like segments collapsed, so the label stays a route pattern. */
export function requestLabel(method: string, pathname: string): string {
  const path = pathname
    .split('/')
    .map((segment) => (/\d|^[A-Za-z0-9_-]{12,}$|%/.test(segment) && !/^v\d$/.test(segment) ? ':id' : segment))
    .join('/');
  return `${method} ${path}`.slice(0, 120);
}

/** Work that overlapped [since, now], longest first. */
export function activitySince(since: number): Array<{ label: string; ms: number; running: boolean }> {
  const now = Date.now();
  return [...open, ...recent.filter((entry) => entry.endedAt! >= since)]
    .map((entry) => ({
      label: entry.label,
      ms: (entry.endedAt ?? now) - entry.startedAt,
      running: entry.endedAt === undefined,
    }))
    .sort((a, b) => b.ms - a.ms)
    .slice(0, 12);
}
