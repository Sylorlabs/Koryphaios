import type { ContextBreakdown } from '@koryphaios/shared';

// ─── Local snapshot ─────────────────────────────────────────────────────────
// The meter's last known reading per chat, kept on this device so a reopened
// chat paints its context immediately instead of waiting on provider discovery
// or a backend round trip. It is always displayed as an estimate and replaced
// by the first authoritative report.

export interface PersistedManagerContext {
  provider: string;
  model: string;
  tokensUsed: number;
  contextMax: number;
  contextKnown: boolean;
  contextBreakdown?: ContextBreakdown;
  savedAt: number;
}

const STORAGE_KEY = 'koryphaios-context-meter-v1';
const MAX_ENTRIES = 100;

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function readAll(): Record<string, PersistedManagerContext> {
  const store = storage();
  if (!store) return {};
  try {
    const parsed = JSON.parse(store.getItem(STORAGE_KEY) ?? '{}') as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, PersistedManagerContext>)
      : {};
  } catch {
    return {};
  }
}

function writeAll(entries: Record<string, PersistedManagerContext>): void {
  const store = storage();
  if (!store) return;
  try {
    store.setItem(STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // Quota or privacy mode: the meter simply waits for the backend.
  }
}

function isPersisted(value: unknown): value is PersistedManagerContext {
  const v = value as PersistedManagerContext | undefined;
  return (
    !!v &&
    typeof v.provider === 'string' &&
    !!v.provider &&
    typeof v.model === 'string' &&
    !!v.model &&
    typeof v.tokensUsed === 'number' &&
    Number.isFinite(v.tokensUsed) &&
    v.tokensUsed > 0 &&
    typeof v.contextMax === 'number' &&
    Number.isFinite(v.contextMax)
  );
}

export function readPersistedManagerContext(sessionId: string): PersistedManagerContext | null {
  if (!sessionId) return null;
  const entry = readAll()[sessionId];
  return isPersisted(entry) ? entry : null;
}

export function writePersistedManagerContext(
  sessionId: string,
  entry: Omit<PersistedManagerContext, 'savedAt'>,
): void {
  if (!sessionId || !isPersisted({ ...entry, savedAt: 0 })) return;
  const entries = readAll();
  delete entries[sessionId];
  entries[sessionId] = { ...entry, savedAt: Date.now() };
  const keys = Object.keys(entries);
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES))) delete entries[key];
  writeAll(entries);
}

export function forgetPersistedManagerContext(sessionId: string): void {
  if (!sessionId) return;
  const entries = readAll();
  if (!(sessionId in entries)) return;
  delete entries[sessionId];
  writeAll(entries);
}
