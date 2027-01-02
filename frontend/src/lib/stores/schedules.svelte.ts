// Scheduled tasks (monitors) created by chats.
//
// Two read projections over GET /api/schedules:
//   - per chat, keyed by sessionId (the chat's "Scheduled tasks" panel);
//   - all schedules (the project-wide Settings list, filtered by the caller).
// Mutations name the schedule and the chat it belongs to explicitly; nothing
// defaults to the open chat.

import { untrack } from 'svelte';
import { apiFetch, parseJsonResponse } from '$lib/api.svelte';
import { apiUrl } from '$lib/utils/api-url';
import { friendlyHttpError } from '$lib/utils/http-error';
import { parseScheduleRow, type ScheduleRow } from '$lib/utils/schedule-format';
import { onSessionRemoved } from './session-removal';
import { toastStore } from './toast.svelte';

export interface ScheduleListState {
  rows: ScheduleRow[];
  loading: boolean;
  loaded: boolean;
  error: string | null;
}

const EMPTY: ScheduleListState = { rows: [], loading: false, loaded: false, error: null };

let bySession = $state<Record<string, ScheduleListState>>({});
let all = $state<ScheduleListState>({ ...EMPTY });
let cancelling = $state<Record<string, boolean>>({});
const sessionGenerations = new Map<string, number>();
let allGeneration = 0;

function errorDetail(body: Record<string, unknown>): string {
  for (const key of ['detail', 'error', 'message']) {
    if (typeof body[key] === 'string' && body[key]) return body[key] as string;
  }
  return '';
}

async function request(query: URLSearchParams): Promise<ScheduleRow[]> {
  const suffix = query.toString();
  const response = await apiFetch(apiUrl(`/api/schedules${suffix ? `?${suffix}` : ''}`));
  const body = await parseJsonResponse<Record<string, unknown>>(response);
  if (!response.ok || body.ok !== true || !Array.isArray(body.data)) {
    throw new Error(
      errorDetail(body) || friendlyHttpError(response.status, 'load scheduled tasks'),
    );
  }
  return (body.data as unknown[])
    .map(parseScheduleRow)
    .filter((row): row is ScheduleRow => row !== null)
    .sort((left, right) => left.nextRunAt - right.nextRunAt);
}

/** Load one chat's schedules. */
async function loadForSession(
  sessionId: string,
  options: { includeInactive?: boolean } = {},
): Promise<void> {
  if (!sessionId) return;
  const generation = (sessionGenerations.get(sessionId) ?? 0) + 1;
  sessionGenerations.set(sessionId, generation);
  // Callers run this from effects; reading the list must not subscribe them to it.
  untrack(() => {
    const prior = bySession[sessionId] ?? EMPTY;
    bySession = { ...bySession, [sessionId]: { ...prior, loading: true, error: null } };
  });
  const query = new URLSearchParams({ sessionId });
  if (options.includeInactive) query.set('includeInactive', '1');
  try {
    const rows = (await request(query)).filter((row) => row.sessionId === sessionId);
    if (sessionGenerations.get(sessionId) !== generation) return;
    bySession = { ...bySession, [sessionId]: { rows, loading: false, loaded: true, error: null } };
  } catch (error) {
    if (sessionGenerations.get(sessionId) !== generation) return;
    bySession = {
      ...bySession,
      [sessionId]: {
        ...(bySession[sessionId] ?? EMPTY),
        loading: false,
        error: error instanceof Error ? error.message : 'Could not load scheduled tasks',
      },
    };
  }
}

/** Load every schedule the host knows about. */
async function loadAll(options: { includeInactive?: boolean } = {}): Promise<void> {
  const generation = ++allGeneration;
  untrack(() => {
    all = { ...all, loading: true, error: null };
  });
  const query = new URLSearchParams();
  if (options.includeInactive) query.set('includeInactive', '1');
  try {
    const rows = await request(query);
    if (generation !== allGeneration) return;
    all = { rows, loading: false, loaded: true, error: null };
  } catch (error) {
    if (generation !== allGeneration) return;
    all = {
      ...all,
      loading: false,
      error: error instanceof Error ? error.message : 'Could not load scheduled tasks',
    };
  }
}

function replaceRow(list: ScheduleRow[], row: ScheduleRow): ScheduleRow[] {
  return list.map((item) => (item.id === row.id ? row : item));
}

/** Cancel one schedule. `sessionId` is the chat that owns it. */
async function cancel(sessionId: string, scheduleId: string): Promise<boolean> {
  if (!sessionId || !scheduleId || cancelling[scheduleId]) return false;
  cancelling = { ...cancelling, [scheduleId]: true };
  try {
    const response = await apiFetch(apiUrl(`/api/schedules/${encodeURIComponent(scheduleId)}`), {
      method: 'DELETE',
    });
    const body = await parseJsonResponse<Record<string, unknown>>(response);
    if (!response.ok || body.ok !== true) {
      toastStore.error(
        errorDetail(body) || friendlyHttpError(response.status, 'cancel the scheduled task'),
      );
      return false;
    }
    const updated = parseScheduleRow(body.data) ?? null;
    const apply = (list: ScheduleRow[]) =>
      updated
        ? replaceRow(list, updated)
        : list.map((row) =>
            row.id === scheduleId ? { ...row, status: 'cancelled' as const } : row,
          );
    const owned = bySession[sessionId];
    if (owned) bySession = { ...bySession, [sessionId]: { ...owned, rows: apply(owned.rows) } };
    all = { ...all, rows: apply(all.rows) };
    toastStore.success('Scheduled task cancelled');
    return true;
  } catch (error) {
    toastStore.error(
      error instanceof Error ? error.message : 'Could not cancel the scheduled task',
    );
    return false;
  } finally {
    const { [scheduleId]: _done, ...rest } = cancelling;
    cancelling = rest;
  }
}

onSessionRemoved((sessionId) => {
  sessionGenerations.delete(sessionId);
  if (!(sessionId in bySession)) return;
  const { [sessionId]: _removed, ...rest } = bySession;
  bySession = rest;
});

export const scheduleStore = {
  forSession(sessionId: string): ScheduleListState {
    return bySession[sessionId] ?? EMPTY;
  },
  get all(): ScheduleListState {
    return all;
  },
  isCancelling(scheduleId: string): boolean {
    return cancelling[scheduleId] === true;
  },
  loadForSession,
  loadAll,
  cancel,
  /** Test-only reset. */
  reset() {
    bySession = {};
    all = { ...EMPTY };
    cancelling = {};
    sessionGenerations.clear();
    allGeneration = 0;
  },
};
