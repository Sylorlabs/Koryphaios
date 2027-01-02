// Automatic resume after a provider usage limit, per chat.
//
// The backend owns a durable record per session and announces every change as
// `session.pending_resume` (session-bound). This store only mirrors it, keyed by
// sessionId: every mutation takes the sessionId first and never defaults to the
// open chat, so a background chat's pause can never appear in another chat.

import type { PendingResumePayload } from '@koryphaios/shared';
import { apiFetch, parseJsonResponse } from '$lib/api.svelte';
import { apiUrl } from '$lib/utils/api-url';
import { friendlyHttpError } from '$lib/utils/http-error';
import { onSessionRemoved, onSessionsRemoved } from './session-removal';
import { toastStore } from './toast.svelte';

type WirePendingResume = NonNullable<PendingResumePayload['pendingResume']>;

/** The client's view. `maxAttempts` is null when the source did not report it
 *  (the GET route returns the stored record, which does not carry it). */
export interface PendingResume extends Omit<WirePendingResume, 'maxAttempts'> {
  maxAttempts: number | null;
}

let records = $state<Record<string, PendingResume>>({});
/** Bumped per session on every authoritative write, so a slow GET started
 *  before a realtime event cannot overwrite the newer event's state. */
const revisions = new Map<string, number>();
let busy = $state<Record<string, 'resume' | 'cancel' | undefined>>({});

function bump(sessionId: string): number {
  const next = (revisions.get(sessionId) ?? 0) + 1;
  revisions.set(sessionId, next);
  return next;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Validate a wire record. Anything malformed is treated as "no pending resume". */
export function normalizePendingResume(
  value: unknown,
  previous?: PendingResume,
): PendingResume | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== 'string' || !record.id) return null;
  if (!isFiniteNumber(record.resumeAt)) return null;
  const state = record.state === 'resuming' ? 'resuming' : 'scheduled';
  const maxAttempts = isFiniteNumber(record.maxAttempts)
    ? record.maxAttempts
    : previous?.id === record.id
      ? previous.maxAttempts
      : null;
  return {
    id: record.id,
    reason: 'usage_limit',
    provider: typeof record.provider === 'string' && record.provider ? record.provider : null,
    model: typeof record.model === 'string' && record.model ? record.model : null,
    resumeAt: record.resumeAt,
    attempt: isFiniteNumber(record.attempt) ? Math.max(0, Math.floor(record.attempt)) : 0,
    maxAttempts,
    state,
    message: typeof record.message === 'string' ? record.message : '',
  };
}

/** "in 4m 05s" until the next automatic attempt. */
export function formatResumeCountdown(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return 'now';
  const total = Math.ceil(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours > 0) return `in ${hours}h ${minutes}m`;
  if (minutes > 0) return `in ${minutes}m ${seconds.toString().padStart(2, '0')}s`;
  return `in ${seconds}s`;
}

function setRecord(sessionId: string, record: PendingResume | null): void {
  if (record) {
    records = { ...records, [sessionId]: record };
    return;
  }
  if (!(sessionId in records)) return;
  const { [sessionId]: _removed, ...rest } = records;
  records = rest;
}

/** Apply a `session.pending_resume` event to the chat it names. */
function applyEvent(sessionId: string, payload: unknown): void {
  if (!sessionId) return;
  bump(sessionId);
  const body = (payload ?? {}) as Partial<PendingResumePayload>;
  setRecord(sessionId, normalizePendingResume(body.pendingResume, records[sessionId]));
}

/** Read the durable record for one chat (on open, and after reconnect). */
async function load(sessionId: string): Promise<void> {
  if (!sessionId) return;
  const revision = revisions.get(sessionId) ?? 0;
  try {
    const response = await apiFetch(
      apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/pending-resume`),
    );
    if (!response.ok) return;
    const body = await parseJsonResponse<{ ok?: boolean; pendingResume?: unknown }>(response);
    if (body.ok !== true) return;
    // A realtime event landed while the read was in flight. It is newer.
    if ((revisions.get(sessionId) ?? 0) !== revision) return;
    setRecord(sessionId, normalizePendingResume(body.pendingResume, records[sessionId]));
  } catch (error) {
    console.debug(
      'Failed to read the pending resume:',
      error instanceof Error ? error.message : String(error),
    );
  }
}

function errorDetail(body: Record<string, unknown>): string {
  for (const key of ['detail', 'error', 'message']) {
    if (typeof body[key] === 'string' && body[key]) return body[key] as string;
  }
  return '';
}

/** "Resume now": run the continuation the timer would have run. */
async function resumeNow(sessionId: string): Promise<boolean> {
  if (!sessionId || busy[sessionId]) return false;
  busy = { ...busy, [sessionId]: 'resume' };
  try {
    const response = await apiFetch(
      apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/resume-now`),
      { method: 'POST' },
    );
    const body = await parseJsonResponse<Record<string, unknown>>(response);
    if (response.status === 404) {
      // Nothing is pending any more: the timer already fired or it was cancelled.
      bump(sessionId);
      setRecord(sessionId, null);
      return false;
    }
    if (!response.ok || body.ok !== true) {
      toastStore.error(errorDetail(body) || friendlyHttpError(response.status, 'resume the chat'));
      return false;
    }
    const current = records[sessionId];
    if (current) setRecord(sessionId, { ...current, state: 'resuming' });
    return true;
  } catch (error) {
    toastStore.error(error instanceof Error ? error.message : 'Could not resume the chat');
    return false;
  } finally {
    busy = { ...busy, [sessionId]: undefined };
  }
}

/** "Cancel": drop the automatic resume. The chat stays paused until the user sends. */
async function cancel(sessionId: string): Promise<boolean> {
  if (!sessionId || busy[sessionId]) return false;
  busy = { ...busy, [sessionId]: 'cancel' };
  try {
    const response = await apiFetch(
      apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/pending-resume`),
      { method: 'DELETE' },
    );
    const body = await parseJsonResponse<Record<string, unknown>>(response);
    if (response.ok && body.ok === true) {
      bump(sessionId);
      setRecord(sessionId, null);
      return true;
    }
    if (response.status === 404) {
      bump(sessionId);
      setRecord(sessionId, null);
      return false;
    }
    toastStore.error(
      errorDetail(body) || friendlyHttpError(response.status, 'cancel the automatic resume'),
    );
    return false;
  } catch (error) {
    toastStore.error(
      error instanceof Error ? error.message : 'Could not cancel the automatic resume',
    );
    return false;
  } finally {
    busy = { ...busy, [sessionId]: undefined };
  }
}

function forget(sessionId: string): void {
  revisions.delete(sessionId);
  setRecord(sessionId, null);
}

onSessionRemoved(forget);
onSessionsRemoved((ids) => {
  for (const id of ids) revisions.delete(id);
  const next = { ...records };
  let changed = false;
  for (const id of ids) {
    if (id in next) {
      delete next[id];
      changed = true;
    }
  }
  if (changed) records = next;
});

export const pendingResumeStore = {
  get(sessionId: string): PendingResume | null {
    return sessionId ? (records[sessionId] ?? null) : null;
  },
  busy(sessionId: string): 'resume' | 'cancel' | undefined {
    return busy[sessionId];
  },
  applyEvent,
  load,
  resumeNow,
  cancel,
  forget,
  /** Test-only reset. */
  reset() {
    records = {};
    busy = {};
    revisions.clear();
  },
};
