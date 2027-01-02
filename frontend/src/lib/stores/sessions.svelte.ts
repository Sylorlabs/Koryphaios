import type { BusySendAction } from '$lib/composer/send-intent';
// Session management store — Svelte 5 runes
// Handles CRUD, rename, search, date grouping, message history

import type {
  Session,
  SessionAgentOverrides,
  CreateGitWorkspaceRequest,
  SessionRunSnapshot,
} from '@koryphaios/shared';
import { loadComposerSessionState, saveComposerSessionState } from './composer-session-state';
import { runStateStore } from './run-state.svelte';
import { toastStore } from './toast.svelte';
import { projectStore } from './project.svelte';
import { sameProjectPath } from '../utils/project-path';
import { resolveSessionSelection } from './session-selection';
import { browser } from '$app/environment';
import { friendlyHttpError } from '$lib/utils/http-error';
import { apiUrl } from '$lib/utils/api-url';
import { apiFetch, parseJsonResponse } from '$lib/api.svelte';
import { notifySessionUnsubscribed } from './session-subscriptions';
import { notifySessionRemoved, notifySessionsRemoved } from './session-removal';
import { loadLastSessionId, saveLastSessionId } from './navigation-preferences';
import {
  parseMessageDisplayProjection,
  type DisplayMessage,
  type MessageDisplayBoundary,
} from '$lib/utils/message-variants';

const NEW_CHAT_BEHAVIOR_KEY = 'koryphaios-new-chat-behavior';

export type NewChatBehavior = 'always-create';

export type LifecycleSession = Session & {
  status?: 'active' | 'archived';
  archivedAt?: number;
};

let sessions = $state<LifecycleSession[]>([]);
let archivedSessions = $state<LifecycleSession[]>([]);
let activeSessionId = $state<string>('');
let selectionGeneration = $state(0);
function selectSession(id: string) {
  if (activeSessionId !== id) selectionGeneration += 1;
  activeSessionId = id;
}
let searchQuery = $state<string>('');
let loading = $state<boolean>(false);
let archivedLoading = $state<boolean>(false);
let archivedLoaded = $state<boolean>(false);
let archivedError = $state<string | null>(null);
let createSessionPromise: Promise<string | null> | null = null;
let fetchSessionsPromise: Promise<boolean> | null = null;
let fetchGeneration = 0;
let archivedFetchGeneration = 0;
let hasRestoredInitialSession = false;
// A websocket update can already be in flight when a session is deleted.
// Keep a short-lived tombstone until the next authoritative list confirms the
// row is gone, rather than allowing that stale event to recreate it in the UI.
const deletedSessionIds = new Set<string>();
// Archiving, like deletion, removes a row from the active projection. Keep a
// lifecycle tombstone so an older session.updated event cannot put that row
// back in the sidebar before the archive/restore revision reaches the client.
const archivedSessionIds = new Set<string>();
const latestSessionVersions = new Map<string, number>();
// Bind boundary metadata to the exact history snapshot that carried it. A
// session-keyed cache lets concurrent reloads pair an older message array with
// a newer CAS boundary (or vice versa), which is unsafe for branch activation.
const messageDisplayBoundaries = new WeakMap<DisplayMessage[], MessageDisplayBoundary>();
interface MessagePageInfo {
  hasMore: boolean;
  oldestMessageId: string | null;
}
const messagePageInfo = new WeakMap<DisplayMessage[], MessagePageInfo>();

function lifecycleVersion(session: LifecycleSession): number | null {
  return typeof session.version === 'number' ? session.version : null;
}

function rememberVersion(session: LifecycleSession): void {
  const version = lifecycleVersion(session);
  if (version === null) return;
  const current = latestSessionVersions.get(session.id);
  if (current === undefined || version >= current) latestSessionVersions.set(session.id, version);
}

function isStaleLifecycleUpdate(session: LifecycleSession): boolean {
  const version = lifecycleVersion(session);
  const current = latestSessionVersions.get(session.id);
  return version !== null && current !== undefined && version < current;
}

function archivedTimestamp(session: LifecycleSession): number {
  return session.archivedAt ?? session.updatedAt;
}

function sortActive(list: LifecycleSession[]): LifecycleSession[] {
  return [...list].sort((left, right) => right.updatedAt - left.updatedAt);
}

function sortArchived(list: LifecycleSession[]): LifecycleSession[] {
  return [...list].sort((left, right) => archivedTimestamp(right) - archivedTimestamp(left));
}

function upsertSession(
  list: LifecycleSession[],
  session: LifecycleSession,
  sorter: (items: LifecycleSession[]) => LifecycleSession[],
): LifecycleSession[] {
  const next = list.some((item) => item.id === session.id)
    ? list.map((item) => (item.id === session.id ? session : item))
    : [session, ...list];
  return sorter(next);
}

function replacementSessionId(remaining: LifecycleSession[]): string {
  remaining = remaining.filter((session) => !session.temporarySideChat);
  if (projectStore.scope === 'project' && projectStore.currentPath) {
    return (
      remaining.find((session) =>
        sameProjectPath(session.workingDirectory, projectStore.currentPath),
      )?.id ?? ''
    );
  }
  return remaining[0]?.id ?? '';
}

function removeFromActiveProjection(id: string): void {
  sessions = sessions.filter((session) => session.id !== id);
  notifySessionUnsubscribed(id);
  if (activeSessionId === id) {
    selectSession(replacementSessionId(sessions));
    saveLastSession(activeSessionId);
  }
}

function responseDetail(body: unknown): string {
  if (!body || typeof body !== 'object') return '';
  const record = body as Record<string, unknown>;
  for (const key of ['detail', 'error', 'message']) {
    if (typeof record[key] === 'string' && record[key]) return record[key];
  }
  return '';
}

function parseResponseBody(text: string): Record<string, unknown> {
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function invalidateSessionFetches(): void {
  fetchGeneration += 1;
  archivedFetchGeneration += 1;
  archivedLoading = false;
}

function loadNewChatBehavior(): NewChatBehavior {
  if (!browser) return 'always-create';
  try {
    localStorage.setItem(NEW_CHAT_BEHAVIOR_KEY, 'always-create');
    return 'always-create';
  } catch (err: unknown) {
    console.debug(
      'Failed to persist new chat behavior:',
      err instanceof Error ? err.message : String(err),
    );
    return 'always-create';
  }
}

let newChatBehavior = $state<NewChatBehavior>(loadNewChatBehavior());

function setNewChatBehavior(behavior: NewChatBehavior): void {
  newChatBehavior = behavior;
  if (!browser) return;
  try {
    localStorage.setItem(NEW_CHAT_BEHAVIOR_KEY, behavior);
  } catch (err: unknown) {
    // Keep the in-memory preference when storage is unavailable.
    console.debug(
      'Failed to persist new chat behavior:',
      err instanceof Error ? err.message : String(err),
    );
  }
}

// Active-session navigation is derived from the backend's authoritative
// updated order. Browser storage contains only an opaque id and is always
// validated against that authoritative list before it can be restored.
function loadLastSession(): string {
  return loadLastSessionId();
}

function saveLastSession(id: string): void {
  if (sessions.some((session) => session.id === id && session.temporarySideChat)) return;
  saveLastSessionId(id);
}

// ─── API calls ──────────────────────────────────────────────────────────────

/** Coalesce refreshes triggered by rapid sends, completions, reconnects, and
 * startup. Only one full session-list request and one reactive replacement may
 * be in flight at a time. */
async function fetchSessions(): Promise<boolean> {
  if (fetchSessionsPromise) return fetchSessionsPromise;
  const request = fetchSessionsRequest();
  fetchSessionsPromise = request;
  try {
    return await request;
  } finally {
    if (fetchSessionsPromise === request) fetchSessionsPromise = null;
  }
}

/** Returns true if sessions loaded successfully, false otherwise (e.g. backend down). */
async function fetchSessionsRequest(): Promise<boolean> {
  if (!browser) return false;
  const myGeneration = ++fetchGeneration;
  try {
    const res = await apiFetch(apiUrl('/api/sessions'));
    const text = await res.text();
    if (!res.ok) {
      let detail = '';
      try {
        const body = text ? JSON.parse(text) : {};
        detail = body.detail ?? body.error ?? '';
        if (detail && import.meta.env.DEV) console.error('fetchSessions backend error:', detail);
      } catch (err: unknown) {
        /* ignore */
        console.debug(
          'Failed to parse fetchSessions error body:',
          err instanceof Error ? err.message : String(err),
        );
      }
      if (!(res.status === 500 && !text.trim())) {
        if (import.meta.env.DEV)
          console.error('fetchSessions failed', { status: res.status, body: text || '(empty)' });
      }
      toastStore.error(detail || friendlyHttpError(res.status, 'load sessions'), {
        onRetry: () => void fetchSessions(),
      });
      return false;
    }
    if (!text.trim()) return false;
    let data: { ok?: boolean; data?: LifecycleSession[]; runStates?: SessionRunSnapshot[] };
    try {
      data = JSON.parse(text);
    } catch (err: unknown) {
      console.debug(
        'Failed to parse sessions response:',
        err instanceof Error ? err.message : String(err),
      );
      return false;
    }
    if (data?.ok && Array.isArray(data.data)) {
      // Session refreshes can overlap during startup, workspace changes, and
      // reconnects. Only the newest response may alter selection or the list.
      if (myGeneration !== fetchGeneration) return true;
      const returnedIds = new Set(data.data.map((session) => session.id));
      for (const id of deletedSessionIds) {
        if (!returnedIds.has(id)) deletedSessionIds.delete(id);
      }
      for (const session of data.data) {
        rememberVersion(session);
        // GET /api/sessions is the authoritative active projection. A returned
        // id therefore confirms that a restore completed, even for a legacy
        // response that does not yet include an explicit status field.
        if (session.status !== 'archived') archivedSessionIds.delete(session.id);
        else archivedSessionIds.add(session.id);
      }
      // A list snapshot can race ahead of this window's own writes: a chat
      // created and messaged in the same beat (still on its default title,
      // waiting to be named) may be missing from `data.data` even though the
      // POST and the first send already succeeded. Replacing the list with
      // the snapshot alone made such a chat vanish from the sidebar forever
      // as soon as the user switched chats. The server list stays
      // authoritative for every id it returned; ids only this window knows
      // about are kept until a later refresh returns them (or a tombstone
      // says they are gone).
      const localOnly = sessions.filter(
        (session) => !session.id.startsWith('linked-') && !returnedIds.has(session.id),
      );
      sessions = sortActive(
        [
          ...data.data,
          ...sessions.filter((session) => session.id.startsWith('linked-')),
          ...localOnly,
        ].filter(
          (session) =>
            session.status !== 'archived' &&
            !deletedSessionIds.has(session.id) &&
            !archivedSessionIds.has(session.id),
        ),
      );
      const activeIds = new Set(sessions.map((session) => session.id));
      for (const snapshot of data.runStates ?? []) {
        if (!activeIds.has(snapshot.sessionId)) continue;
        // The same revision guard as WS delivery prevents a delayed HTTP
        // response from overwriting a more recent live failure/status.
        runStateStore.applyEvent({
          type: 'run.state',
          sessionId: snapshot.sessionId,
          timestamp: snapshot.updatedAt,
          payload: { snapshot, transition: null },
        });
      }
      const requestedRestore = hasRestoredInitialSession ? '' : loadLastSession();
      const storedSessionId = sessions.some((s) => s.id === requestedRestore && s.temporarySideChat)
        ? ''
        : requestedRestore;
      hasRestoredInitialSession = true;
      selectSession(
        resolveSessionSelection({
          storedSessionId,
          currentActiveId: activeSessionId,
          sessionIds: sessions.map((s) => s.id),
        }),
      );
      // Selection invariants live in resolveSessionSelection (session-selection.ts):
      // stored restore wins, vanished actives clear, empty stays empty.

      // Save the resolved active session
      if (activeSessionId) {
        saveLastSession(activeSessionId);
        // Project/workspace navigation is restored through the authenticated
        // backend workspace state, never a browser cache or an unchecked
        // session path. The page reconciler handles the selected session.
      }
      return true;
    }
    return false;
  } catch (err) {
    if (import.meta.env.DEV) console.error('fetchSessions exception', err);
    toastStore.error('Failed to load sessions', { onRetry: () => void fetchSessions() });
    return false;
  }
}

/** Load the settings-only archived projection without mixing it into the
 * active sidebar list. Returns false with an inspectable error for retry UI. */
async function fetchArchivedSessions(): Promise<boolean> {
  if (!browser) return false;
  const myGeneration = ++archivedFetchGeneration;
  archivedLoading = true;
  archivedError = null;
  try {
    const res = await apiFetch(apiUrl('/api/sessions/archived'));
    const text = await res.text();
    const body = parseResponseBody(text);
    if (!res.ok || body.ok !== true || !Array.isArray(body.data)) {
      if (myGeneration !== archivedFetchGeneration) return false;
      archivedError = responseDetail(body) || friendlyHttpError(res.status, 'load archived chats');
      return false;
    }

    if (myGeneration !== archivedFetchGeneration) return true;
    const returned = body.data as LifecycleSession[];
    for (const session of returned) {
      rememberVersion(session);
      archivedSessionIds.add(session.id);
    }
    archivedSessions = sortArchived(
      returned.filter((session) => !deletedSessionIds.has(session.id)),
    );
    // A server-side archive is authoritative even if this window did not
    // initiate it. Remove those rows from the active projection now.
    const archivedIds = new Set(returned.map((session) => session.id));
    const activeWasArchived = activeSessionId ? archivedIds.has(activeSessionId) : false;
    sessions = sessions.filter((session) => !archivedIds.has(session.id));
    if (activeWasArchived) {
      notifySessionUnsubscribed(activeSessionId);
      selectSession(replacementSessionId(sessions));
      saveLastSession(activeSessionId);
    }
    archivedLoaded = true;
    return true;
  } catch (err: unknown) {
    if (myGeneration !== archivedFetchGeneration) return false;
    archivedError = err instanceof Error ? err.message : 'Failed to load archived chats';
    return false;
  } finally {
    if (myGeneration === archivedFetchGeneration) archivedLoading = false;
  }
}

/** Create a fresh chat in the explicitly selected project. */
async function newChat(_opts: { shift?: boolean } = {}): Promise<string | null> {
  return createSession();
}

async function createSession(
  opts: { workingDirectory?: string | null; git?: CreateGitWorkspaceRequest } = {},
): Promise<string | null> {
  if (createSessionPromise) return createSessionPromise;
  createSessionPromise = createSessionRequest(opts);
  try {
    return await createSessionPromise;
  } finally {
    createSessionPromise = null;
  }
}

// A side chat has its own durable session and subscription. It must neither
// take over the displayed feed nor share a pending foreground creation.
async function createSideChat(parentId: string): Promise<string | null> {
  if (!parentId || parentId !== activeSessionId) return null;
  const parent = sessions.find((item) => item.id === parentId);
  if (!parent) return null;
  // An isolated chat's workingDirectory names its source repository. Bind the
  // side chat to the actual files visible in this chat's terminal and Changes.
  const workingDirectory = parent.gitWorkspace?.path ?? parent.workingDirectory;
  if (!workingDirectory) {
    toastStore.error('This chat needs a project folder before you can start a side chat.');
    return null;
  }
  return forkSession(parentId, undefined, { background: true });
}

async function createSessionRequest(
  opts: {
    workingDirectory?: string | null;
    git?: CreateGitWorkspaceRequest;
    backgroundFor?: string;
  } = {},
): Promise<string | null> {
  try {
    const workingDirectory = opts.workingDirectory ?? projectStore.currentPath ?? null;
    if (!workingDirectory) {
      toastStore.error('Choose a project folder before starting a chat');
      return null;
    }
    const res = await apiFetch(apiUrl('/api/sessions'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(opts.git && workingDirectory ? { 'X-Koryphaios-Project': workingDirectory } : {}),
      },
      body: JSON.stringify({
        title: 'New Session',
        ...(workingDirectory ? { workingDirectory } : {}),
        ...(opts.git ? { git: opts.git } : {}),
      }),
    });
    const text = await res.text();
    if (!res.ok) {
      toastStore.error(
        responseDetail(parseResponseBody(text)) || friendlyHttpError(res.status, 'create session'),
      );
      return null;
    }
    let data: { ok?: boolean; data?: Session };
    try {
      data = text ? JSON.parse(text) : {};
    } catch (err: unknown) {
      console.debug(
        'Failed to parse create session response:',
        err instanceof Error ? err.message : String(err),
      );
      return null;
    }
    if (data?.ok && data?.data) {
      if (opts.backgroundFor) {
        if (opts.backgroundFor !== activeSessionId) return null;
        invalidateSessionFetches();
        sessions = upsertSession(sessions, data.data, sortActive);
        return data.data.id;
      }
      // Prepend the new session. If the new session is filtered out of the
      // current sidebar view (e.g. it's workspace-level but the slider is on
      // 'project'), flip the slider to 'all' so the user can always see the
      // chat they just created.
      invalidateSessionFetches();
      sessions = upsertSession(sessions, data.data, sortActive);
      selectSession(data.data.id);
      saveLastSession(activeSessionId);
      if (
        projectStore.workspaceRoot &&
        projectStore.scope === 'project' &&
        !data.data.workingDirectory
      ) {
        projectStore.setScope('all');
      }
      return data.data.id;
    }
  } catch (err: unknown) {
    console.warn('Failed to create session:', err instanceof Error ? err.message : String(err));
    toastStore.error('Failed to create session');
  }
  return null;
}

/** Why a fork request was refused, in the reader's terms. */
function forkRefusal(status: number, detail: string): string {
  if (detail) return detail;
  if (status === 400) return 'This chat has no finished message to fork from yet.';
  if (status === 404) return 'That message is no longer in this chat.';
  if (status === 409) return 'That turn is still running. Fork once it finishes.';
  return friendlyHttpError(status, 'fork');
}

const forksInFlight = new Set<string>();

/**
 * Fork a chat: the backend copies the lineage up to `messageId` (or, without
 * one, up to the chat's latest finished point) into a new chat, which becomes
 * the active session. The source chat is left untouched. A toast links back.
 */
async function forkSession(
  sourceSessionId: string,
  messageId?: string,
  options: { title?: string; background?: boolean } = {},
): Promise<string | null> {
  if (!sourceSessionId) return null;
  const key = `${sourceSessionId}:${messageId ?? ''}:${options.background ? 'side' : 'fork'}`;
  if (forksInFlight.has(key)) return null;
  forksInFlight.add(key);
  // Capture local user selections at the time the fork is requested, not when
  // the network reply arrives. Draft text and attachments are not copied.
  const composerSnapshot = options.background
    ? loadComposerSessionState(sourceSessionId)
    : undefined;
  try {
    const res = await apiFetch(
      apiUrl(`/api/sessions/${encodeURIComponent(sourceSessionId)}/fork`),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(messageId ? { messageId } : {}),
          ...(options.title ? { title: options.title } : {}),
          ...(options.background ? { sideChat: true } : {}),
        }),
      },
    );
    const text = await res.text();
    const data = parseResponseBody(text);
    const session = (data as { data?: Session }).data;
    if (!res.ok || data.ok !== true || !session?.id) {
      toastStore.error(forkRefusal(res.status, responseDetail(data)));
      return null;
    }
    const sourceTitle = sessions.find((item) => item.id === sourceSessionId)?.title;
    rememberVersion(session);
    invalidateSessionFetches();
    if (composerSnapshot) saveComposerSessionState(session.id, composerSnapshot);
    sessions = upsertSession(sessions, session, sortActive);
    if (options.background) return session.id;
    selectSession(session.id);
    saveLastSession(activeSessionId);
    if (
      projectStore.workspaceRoot &&
      projectStore.scope === 'project' &&
      !session.workingDirectory
    ) {
      projectStore.setScope('all');
    }
    toastStore.success('Forked into a new chat', {
      duration: 8000,
      action: {
        label: sourceTitle ? `Back to ${truncateTitle(sourceTitle)}` : 'Back to source',
        run: () => openSession(sourceSessionId),
      },
    });
    return session.id;
  } catch (err: unknown) {
    console.warn('Failed to fork:', err instanceof Error ? err.message : String(err));
    toastStore.error('Failed to fork');
    return null;
  } finally {
    forksInFlight.delete(key);
  }
}

function truncateTitle(title: string, max = 28): string {
  return title.length > max ? `${title.slice(0, max - 1)}…` : title;
}

/** Open a chat that is in the active list. Returns false when it is not. */
function openSession(id: string): boolean {
  if (!sessions.some((session) => session.id === id)) {
    toastStore.error('That chat is no longer available');
    return false;
  }
  selectSession(id);
  saveLastSession(id);
  return true;
}

export type ForkMergeMode = 'summary' | 'messages';

/**
 * Merge a fork's new work back into the chat it came from. `forkSessionId` is
 * the fork. The backend appends one host-authored entry to the source and marks
 * the fork merged; both rows come back and are applied here.
 */
async function mergeFork(forkSessionId: string, mode: ForkMergeMode): Promise<boolean> {
  if (!forkSessionId) return false;
  try {
    const res = await apiFetch(
      apiUrl(`/api/sessions/${encodeURIComponent(forkSessionId)}/merge-fork`),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      },
    );
    const body = parseResponseBody(await res.text());
    const result = body.data as { fork?: Session; source?: Session } | undefined;
    if (!res.ok || body.ok !== true) {
      const detail = responseDetail(body);
      toastStore.error(
        detail ||
          (res.status === 409
            ? 'Wait for active work in both chats to finish before merging.'
            : friendlyHttpError(res.status, 'merge the fork')),
      );
      return false;
    }
    if (result?.fork) handleSessionUpdate(result.fork);
    if (result?.source) handleSessionUpdate(result.source);
    const sourceId = result?.source?.id;
    toastStore.success(
      mode === 'summary'
        ? 'Summary merged into the source chat'
        : 'Messages merged into the source chat',
      sourceId
        ? { duration: 8000, action: { label: 'Open source', run: () => openSession(sourceId) } }
        : undefined,
    );
    return true;
  } catch (err: unknown) {
    console.warn('Failed to merge fork:', err instanceof Error ? err.message : String(err));
    toastStore.error('Failed to merge the fork');
    return false;
  }
}

async function renameSession(id: string, title: string): Promise<boolean> {
  try {
    const res = await apiFetch(apiUrl(`/api/sessions/${id}`), {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title }),
    });
    const text = await res.text();
    const data = parseResponseBody(text);
    if (!res.ok || data.ok !== true) {
      toastStore.error(responseDetail(data) || friendlyHttpError(res.status, 'rename chat'));
      return false;
    }

    const current =
      sessions.find((session) => session.id === id) ??
      archivedSessions.find((session) => session.id === id);
    const updated =
      data.data && typeof data.data === 'object'
        ? (data.data as LifecycleSession)
        : current
          ? { ...current, title }
          : null;
    if (updated) {
      rememberVersion(updated);
      archivedFetchGeneration += 1;
      archivedLoading = false;
      sessions = sessions.map((session) => (session.id === id ? updated : session));
      archivedSessions = archivedSessions.map((session) => (session.id === id ? updated : session));
    }
    toastStore.success('Chat renamed');
    return true;
  } catch (err: unknown) {
    console.warn('Failed to rename session:', err instanceof Error ? err.message : String(err));
    toastStore.error('Failed to rename chat');
    return false;
  }
}

async function archiveSession(id: string): Promise<boolean> {
  const current = sessions.find((session) => session.id === id);
  if (!current) return false;
  try {
    const res = await apiFetch(apiUrl(`/api/sessions/${id}/archive`), { method: 'POST' });
    const text = await res.text();
    const body = parseResponseBody(text);
    if (!res.ok || body.ok !== true) {
      toastStore.error(responseDetail(body) || friendlyHttpError(res.status, 'archive chat'));
      return false;
    }

    const archived =
      body.data && typeof body.data === 'object'
        ? (body.data as LifecycleSession)
        : ({ ...current, status: 'archived', archivedAt: Date.now() } satisfies LifecycleSession);
    rememberVersion(archived);
    invalidateSessionFetches();
    archivedSessionIds.add(id);
    archivedSessions = upsertSession(archivedSessions, archived, sortArchived);
    removeFromActiveProjection(id);
    toastStore.success('Chat archived', {
      duration: 6000,
      action: () => void restoreSession(id),
      actionLabel: 'Undo',
    });
    return true;
  } catch (err: unknown) {
    console.warn('Failed to archive session:', err instanceof Error ? err.message : String(err));
    toastStore.error('Failed to archive chat');
    return false;
  }
}

async function restoreSession(id: string): Promise<boolean> {
  const current = archivedSessions.find((session) => session.id === id);
  try {
    const res = await apiFetch(apiUrl(`/api/sessions/${id}/restore`), { method: 'POST' });
    const text = await res.text();
    const body = parseResponseBody(text);
    if (!res.ok || body.ok !== true) {
      toastStore.error(responseDetail(body) || friendlyHttpError(res.status, 'restore chat'));
      return false;
    }

    const restoredFallback = current
      ? (({ archivedAt: _archivedAt, ...session }) => ({
          ...session,
          status: 'active' as const,
        }))(current)
      : null;
    const restored =
      body.data && typeof body.data === 'object'
        ? (body.data as LifecycleSession)
        : restoredFallback;
    if (!restored) {
      toastStore.error('The restored chat was not returned by the backend');
      return false;
    }
    rememberVersion(restored);
    invalidateSessionFetches();
    deletedSessionIds.delete(id);
    archivedSessionIds.delete(id);
    archivedSessions = archivedSessions.filter((session) => session.id !== id);
    sessions = upsertSession(sessions, restored, sortActive);
    toastStore.success('Chat restored to the sidebar');
    return true;
  } catch (err: unknown) {
    console.warn('Failed to restore session:', err instanceof Error ? err.message : String(err));
    toastStore.error('Failed to restore chat');
    return false;
  }
}

async function saveSideChat(id: string): Promise<boolean> {
  try {
    const res = await apiFetch(apiUrl(`/api/sessions/${encodeURIComponent(id)}/save-side-chat`), {
      method: 'POST',
      headers: { 'X-Koryphaios-Session': id },
    });
    const body = await res.json();
    if (!res.ok || !body?.ok || body.data?.id !== id || body.data.temporarySideChat) {
      toastStore.error('Could not save this side chat to the sidebar');
      return false;
    }
    handleSessionUpdate(body.data);
    return true;
  } catch {
    toastStore.error('Could not save this side chat to the sidebar');
    return false;
  }
}

async function setInteractionMode(id: string, interactionMode: 'act' | 'plan'): Promise<boolean> {
  try {
    const res = await apiFetch(apiUrl(`/api/sessions/${id}`), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ interactionMode }),
    });
    const data = await res.json();
    if (!res.ok || !data?.ok || !data.data) throw new Error('Mode update failed');
    sessions = sessions.map((session) => (session.id === id ? data.data : session));
    return true;
  } catch (err: unknown) {
    console.warn(
      'Failed to set interaction mode:',
      err instanceof Error ? err.message : String(err),
    );
    toastStore.error('Could not change the conversation mode');
    return false;
  }
}

async function setBusySendAction(id: string, action: BusySendAction): Promise<boolean> {
  try {
    const response = await apiFetch(apiUrl(`/api/sessions/${encodeURIComponent(id)}`), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Koryphaios-Session': id },
      body: JSON.stringify({ busySendAction: action }),
    });
    const result = await parseJsonResponse<{
      ok?: boolean;
      data?: LifecycleSession;
      error?: string;
    }>(response);
    const updated = result.data;
    if (!response.ok || !result.ok || updated?.id !== id) {
      throw new Error(result.error || 'Could not save the chat’s send preference.');
    }
    rememberVersion(updated);
    sessions = sessions.map((session) =>
      session.id === id && (updated.version ?? 0) >= (session.version ?? 0) ? updated : session,
    );
    return true;
  } catch (error) {
    toastStore.error(
      error instanceof Error ? error.message : 'Could not save the chat’s send preference.',
    );
    return false;
  }
}

/**
 * Persist a per-chat control (approval preset, agent mode, critic toggle) on
 * the session itself so it does not leak into the rest of the project. The
 * update is applied optimistically and rolled back if the PATCH fails, so the
 * composer never shows a posture the backend is not enforcing.
 */
async function setSessionAgentOverrides(
  id: string,
  overrides: SessionAgentOverrides,
): Promise<boolean> {
  const prior = sessions.find((session) => session.id === id)?.agentOverrides;
  const merged: SessionAgentOverrides = { ...(prior ?? {}), ...overrides };
  const previousSessions = sessions;
  sessions = sessions.map((session) =>
    session.id === id
      ? {
          ...session,
          agentOverrides: Object.keys(merged).length > 0 ? merged : undefined,
        }
      : session,
  );
  try {
    const res = await apiFetch(apiUrl(`/api/sessions/${id}`), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentOverrides: merged }),
    });
    const data = await res.json();
    if (!res.ok || !data?.ok || !data.data) throw new Error('Agent override update failed');
    sessions = sessions.map((session) => (session.id === id ? data.data : session));
    return true;
  } catch (err: unknown) {
    console.warn(
      'Failed to set per-chat agent overrides:',
      err instanceof Error ? err.message : String(err),
    );
    sessions = previousSessions;
    toastStore.error('Could not update this chat’s controls');
    return false;
  }
}

async function deleteSession(id: string): Promise<boolean> {
  try {
    const res = await apiFetch(apiUrl(`/api/sessions/${id}`), {
      method: 'DELETE',
    });
    const text = await res.text();
    if (!res.ok) {
      let detail = '';
      try {
        const body = text ? JSON.parse(text) : {};
        detail = body.error ?? '';
      } catch (err: unknown) {
        /* ignore */
        console.debug(
          'Failed to parse delete session error body:',
          err instanceof Error ? err.message : String(err),
        );
      }
      toastStore.error(detail || friendlyHttpError(res.status, 'delete session'));
      return false;
    }
    deletedSessionIds.add(id);
    invalidateSessionFetches();
    archivedSessionIds.delete(id);
    archivedSessions = archivedSessions.filter((session) => session.id !== id);
    removeFromActiveProjection(id);
    notifySessionRemoved(id);
    toastStore.success('Chat deleted');
    return true;
  } catch (err) {
    if (import.meta.env.DEV) console.error('deleteSession exception:', err);
    toastStore.error('Failed to delete chat');
    return false;
  }
}

async function deleteAllSessions(): Promise<boolean> {
  try {
    const res = await apiFetch(apiUrl('/api/sessions'), { method: 'DELETE' });
    const text = await res.text();
    let data: { ok?: boolean; error?: string; deleted?: number } = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch (err: unknown) {
      /* The status-based fallback below remains actionable. */
      console.debug(
        'Failed to parse delete all sessions response:',
        err instanceof Error ? err.message : String(err),
      );
    }
    if (!res.ok || !data.ok) {
      toastStore.error(data.error || friendlyHttpError(res.status, 'delete all sessions'));
      return false;
    }

    const erased = [
      ...sessions.filter((session) => !session.id.startsWith('linked-')),
      ...archivedSessions,
    ];
    for (const session of erased) {
      deletedSessionIds.add(session.id);
      notifySessionUnsubscribed(session.id);
    }
    sessions = sessions.filter((session) => session.id.startsWith('linked-'));
    archivedSessions = [];
    archivedSessionIds.clear();
    archivedLoaded = true;
    archivedError = null;
    if (!activeSessionId.startsWith('linked-')) {
      selectSession('');
      saveLastSession('');
    }
    notifySessionsRemoved(erased.map((session) => session.id));
    toastStore.success(
      data.deleted === 1 ? '1 session deleted' : `${data.deleted ?? 0} sessions deleted`,
    );
    return true;
  } catch (err) {
    if (import.meta.env.DEV) console.error('deleteAllSessions exception:', err);
    toastStore.error('Failed to delete all sessions');
    return false;
  }
}

// Transcripts load newest-first and page backwards. Opening a chat must not
// fetch (or lay out) the whole conversation: the newest page is deliberately
// small, and scrolling up pulls the previous page on demand through
// feedStore.loadOlderSessionMessages, which passes a `before` cursor.
const INITIAL_MESSAGE_PAGE_SIZE = 50;
const OLDER_MESSAGE_PAGE_SIZE = 120;

async function fetchMessages(
  sessionId: string,
  signal?: AbortSignal,
  options: { beforeMessageId?: string; limit?: number } = {},
): Promise<DisplayMessage[]> {
  const params = new URLSearchParams({
    limit: String(
      options.limit ??
        (options.beforeMessageId ? OLDER_MESSAGE_PAGE_SIZE : INITIAL_MESSAGE_PAGE_SIZE),
    ),
  });
  if (options.beforeMessageId) params.set('before', options.beforeMessageId);
  const res = await apiFetch(apiUrl(`/api/messages/${sessionId}?${params.toString()}`), {
    signal,
    headers: { 'X-Koryphaios-Session': sessionId },
  });
  const text = await res.text();
  let data: { ok?: boolean; data?: unknown; error?: string };
  try {
    data = text ? JSON.parse(text) : {};
  } catch (err: unknown) {
    console.debug(
      'Failed to parse messages response:',
      err instanceof Error ? err.message : String(err),
    );
    throw new Error('Chat history returned an invalid response.');
  }
  if (!res.ok || !data.ok) {
    throw new Error(data.error || friendlyHttpError(res.status, 'load chat history'));
  }
  try {
    const projection = parseMessageDisplayProjection(data.data);
    messageDisplayBoundaries.set(projection.messages, projection.boundary);
    messagePageInfo.set(projection.messages, {
      hasMore: projection.hasMore,
      oldestMessageId: projection.oldestMessageId,
    });
    return projection.messages;
  } catch (error) {
    if (error instanceof Error) throw error;
    throw new Error(data.error || 'Chat history was not returned by the backend.');
  }
}

// ─── Session grouping by date ───────────────────────────────────────────────

interface SessionGroup {
  label: string;
  sessions: Session[];
}

function groupByDate(sessionList: Session[]): SessionGroup[] {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const yesterday = today - 86400000;
  const weekAgo = today - 7 * 86400000;

  const groups: Record<string, Session[]> = {
    Today: [],
    Yesterday: [],
    'This week': [],
    Older: [],
  };

  for (const s of sessionList) {
    if (s.updatedAt >= today) groups['Today'].push(s);
    else if (s.updatedAt >= yesterday) groups['Yesterday'].push(s);
    else if (s.updatedAt >= weekAgo) groups['This week'].push(s);
    else groups['Older'].push(s);
  }

  return Object.entries(groups)
    .filter(([, list]) => list.length > 0)
    .map(([label, list]) => ({ label, sessions: list }));
}

// Handle WebSocket updates to sessions
function handleSessionUpdate(session: LifecycleSession) {
  if (deletedSessionIds.has(session.id)) return;
  if (isStaleLifecycleUpdate(session)) return;
  rememberVersion(session);

  const belongsToArchive =
    session.status === 'archived' ||
    (session.status !== 'active' && archivedSessionIds.has(session.id));
  if (belongsToArchive) {
    invalidateSessionFetches();
    archivedSessionIds.add(session.id);
    archivedSessions = upsertSession(archivedSessions, session, sortArchived);
    removeFromActiveProjection(session.id);
    return;
  }

  // A list request started before a new chat/update must not erase it when
  // that older response arrives (including cross-window creation notices).
  invalidateSessionFetches();
  archivedSessionIds.delete(session.id);
  archivedSessions = archivedSessions.filter((item) => item.id !== session.id);
  sessions = upsertSession(sessions, session, sortActive);
}

function handleSessionDeleted(sessionId: string) {
  if (deletedSessionIds.has(sessionId)) return;
  invalidateSessionFetches();
  deletedSessionIds.add(sessionId);
  archivedSessionIds.delete(sessionId);
  archivedSessions = archivedSessions.filter((session) => session.id !== sessionId);
  removeFromActiveProjection(sessionId);
  notifySessionRemoved(sessionId);
}

// ─── Exported Store ─────────────────────────────────────────────────────────

export const sessionStore = {
  attachDeviceSession(session: LifecycleSession) {
    sessions = [session, ...sessions.filter((item) => item.id !== session.id)];
  },
  get sessions() {
    return sessions;
  },
  get archivedSessions() {
    return archivedSessions.filter((session) => !session.temporarySideChat);
  },
  get archivedLoading() {
    return archivedLoading;
  },
  get archivedLoaded() {
    return archivedLoaded;
  },
  get archivedError() {
    return archivedError;
  },
  get activeSessionId() {
    return activeSessionId;
  },
  get selectionGeneration() {
    return selectionGeneration;
  },
  set activeSessionId(id: string) {
    selectSession(id);
    saveLastSession(id);
  },
  get searchQuery() {
    return searchQuery;
  },
  set searchQuery(q: string) {
    searchQuery = q;
  },
  get loading() {
    return loading;
  },
  get newChatBehavior() {
    return newChatBehavior;
  },
  setNewChatBehavior,

  get filteredSessions(): Session[] {
    // Project scope first: only the open project's chats (legacy sessions with
    // no workingDirectory stay visible in the 'all' scope, never lost).
    let scoped = sessions.filter(
      (session) => !session.id.startsWith('linked-') && !session.temporarySideChat,
    );
    if (projectStore.scope === 'project' && projectStore.currentPath) {
      scoped = scoped.filter((s) => sameProjectPath(s.workingDirectory, projectStore.currentPath));
    }
    if (!searchQuery.trim()) return scoped;
    const q = searchQuery.toLowerCase();
    return scoped.filter((s) => s.title.toLowerCase().includes(q));
  },

  /** Sessions belonging to a specific project path (used on project open). */
  sessionsForProject(path: string): Session[] {
    return sessions.filter(
      (s) => !s.temporarySideChat && sameProjectPath(s.workingDirectory, path),
    );
  },

  get groupedSessions(): SessionGroup[] {
    return groupByDate(this.filteredSessions);
  },

  /** Demo-mode only: inject canned sessions + active id (no backend). */
  seedDemoSessions(list: LifecycleSession[], activeId: string) {
    sessions = list;
    archivedSessions = [];
    selectSession(activeId);
    archivedError = null;
    archivedLoaded = false;
    archivedSessionIds.clear();
    deletedSessionIds.clear();
    latestSessionVersions.clear();
    for (const session of list) rememberVersion(session);
  },
  fetchSessions,
  fetchArchivedSessions,
  createSession,
  createSideChat,
  saveSideChat,
  forkSession,
  mergeFork,
  openSession,
  /** A chat from the active or archived projection, by id. */
  getSession(id: string): LifecycleSession | undefined {
    return (
      sessions.find((session) => session.id === id) ??
      archivedSessions.find((session) => session.id === id)
    );
  },
  newChat,
  renameSession,
  archiveSession,
  restoreSession,
  setInteractionMode,
  setBusySendAction,
  setSessionAgentOverrides,
  deleteSession,
  deleteAllSessions,
  fetchMessages,
  getMessagePageInfo(messages: DisplayMessage[]): MessagePageInfo | undefined {
    return messagePageInfo.get(messages);
  },
  copyMessageDisplayMetadata(
    target: DisplayMessage[],
    source: DisplayMessage[],
    page?: MessagePageInfo,
  ) {
    const boundary = messageDisplayBoundaries.get(source);
    if (boundary) messageDisplayBoundaries.set(target, boundary);
    const sourcePage = page ?? messagePageInfo.get(source);
    if (sourcePage) messagePageInfo.set(target, sourcePage);
  },
  getMessageDisplayBoundary(messages: DisplayMessage[]): MessageDisplayBoundary | undefined {
    return messageDisplayBoundaries.get(messages);
  },
  handleSessionUpdate,
  handleSessionDeleted,
};
