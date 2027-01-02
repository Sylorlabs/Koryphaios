import type { Checklist, ChecklistItemStatus, ChecklistScope } from '@koryphaios/shared';
import { checklistProgress } from '@koryphaios/shared';
import { apiFetch } from '$lib/api.svelte';
import { apiUrl } from '$lib/utils/api-url';
import { browser } from '$app/environment';
import { sessionStore } from './sessions.svelte';

let checklists = $state<Checklist[]>([]);
let scopeMembers = $state<Record<string, string[]>>({});
let scopeBindings = $state<Record<string, string>>({});
function bindingFor(sessionId: string): string {
  return sessionStore.sessions?.find((session) => session.id === sessionId)?.workingDirectory ?? '';
}
const watched = new Map<string, number>();
const requestSequence = new Map<string, number>();
let error = $state('');
// Bumped on every local write so a reload cannot clobber a checklist that a
// live event or a user action landed while the GET was still in flight.
let revision = 0;
const revisions = new Map<string, number>();

async function request(
  path: string,
  init?: RequestInit,
  sessionId = sessionStore.activeSessionId,
): Promise<Checklist> {
  if (!sessionId) throw new Error('Open a chat before accessing checklists.');
  const res = await apiFetch(apiUrl(path), {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
      'X-Koryphaios-Session': sessionId,
    },
  });
  const data = await res.json().catch(() => null);
  if (!data?.ok) throw new Error(data?.error ?? 'Checklist request failed');
  return data.data as Checklist;
}

/** One upsert point, so a change made by the user and one made by an agent land
 *  in the same list in the same way. */
function upsert(checklist: Checklist, authorizedSession?: string): Checklist {
  checklists = checklists.some((entry) => entry.id === checklist.id)
    ? checklists.map((entry) => (entry.id === checklist.id ? checklist : entry))
    : [checklist, ...checklists];
  revisions.set(checklist.id, ++revision);
  if (authorizedSession) {
    const binding = bindingFor(authorizedSession);
    const ids =
      scopeBindings[authorizedSession] === binding ? (scopeMembers[authorizedSession] ?? []) : [];
    scopeBindings = { ...scopeBindings, [authorizedSession]: binding };
    if (!ids.includes(checklist.id))
      scopeMembers = { ...scopeMembers, [authorizedSession]: [...ids, checklist.id] };
  }
  return checklist;
}

async function refresh(sessionId = sessionStore.activeSessionId) {
  if (!browser || !sessionId) return;
  error = '';
  const binding = bindingFor(sessionId);
  const startedAt = revision;
  const requestId = (requestSequence.get(sessionId) ?? 0) + 1;
  requestSequence.set(sessionId, requestId);
  try {
    const res = await apiFetch(apiUrl('/api/checklists?includeArchived=true'), {
      headers: { 'X-Koryphaios-Session': sessionId },
    });
    const data = await res.json().catch(() => null);
    if (!data?.ok) throw new Error(data?.error ?? 'Checklist request failed');
    if (requestSequence.get(sessionId) !== requestId || bindingFor(sessionId) !== binding) return;
    // The authenticated server response is the authoritative shared-scope
    // membership for this chat. A response for A must not erase B's cache.
    const incoming = data.data as Checklist[];
    const previousIds = scopeMembers[sessionId] ?? [];
    const localDuringLoad = checklists.filter(
      (row) =>
        (revisions.get(row.id) ?? 0) > startedAt &&
        (row.sessionId === sessionId || previousIds.includes(row.id)),
    );
    const validIds = [
      ...new Set([...incoming.map((row) => row.id), ...localDuringLoad.map((row) => row.id)]),
    ];
    const merged = new Map(checklists.map((row) => [row.id, row]));
    for (const row of incoming) {
      if ((revisions.get(row.id) ?? 0) <= startedAt) merged.set(row.id, row);
    }
    // Private rows have one owner. Remove missing private rows only for this
    // exact chat, leaving sibling sessions and shared cached content alone.
    checklists = [...merged.values()].filter(
      (row) => row.scope !== 'session' || row.sessionId !== sessionId || validIds.includes(row.id),
    );
    scopeBindings = { ...scopeBindings, [sessionId]: binding };
    scopeMembers = { ...scopeMembers, [sessionId]: validIds };
  } catch (err) {
    if (requestSequence.get(sessionId) !== requestId) return;
    error = err instanceof Error ? err.message : 'Checklist request failed';
  }
}

function watchContext(sessionId: string): () => void {
  if (!sessionId) return () => {};
  watched.set(sessionId, (watched.get(sessionId) ?? 0) + 1);
  void refresh(sessionId);
  return () => {
    const count = watched.get(sessionId) ?? 1;
    if (count <= 1) watched.delete(sessionId);
    else watched.set(sessionId, count - 1);
  };
}

function refreshWatched() {
  for (const id of new Set([...watched.keys(), sessionStore.activeSessionId].filter(Boolean)))
    void refresh(id);
}

async function create(input: {
  title: string;
  items?: string[];
  scope?: ChecklistScope;
  projectPath?: string;
  sessionId?: string;
}) {
  const sessionId = input.sessionId ?? sessionStore.activeSessionId;
  if (!sessionId) throw new Error('Open a chat before creating a checklist.');
  return upsert(
    await request(
      '/api/checklists',
      {
        method: 'POST',
        headers: sessionId ? { 'X-Koryphaios-Session': sessionId } : undefined,
        // A list started from a chat belongs to that chat. Workspace scope is
        // reachable from every chat by design, so leaving it as the default made
        // a plan the user opened in one chat turn up in all of them.
        body: JSON.stringify({
          ...input,
          ...(sessionId ? { sessionId } : {}),
          scope: input.scope ?? 'session',
        }),
      },
      sessionId,
    ),
    sessionId,
  );
}

/** Replace the plan. Existing items keep their state because the server reads
 *  status from disk rather than from this payload. */
async function editItems(
  id: string,
  items: { id?: string; title: string; order?: number }[],
  sessionId = sessionStore.activeSessionId,
) {
  return upsert(
    await request(
      `/api/checklists/${id}/items`,
      {
        method: 'PATCH',
        body: JSON.stringify({ items }),
      },
      sessionId,
    ),
    sessionId,
  );
}

async function addItems(id: string, titles: string[], sessionId = sessionStore.activeSessionId) {
  return upsert(
    await request(
      `/api/checklists/${id}/items`,
      {
        method: 'POST',
        headers: sessionId ? { 'X-Koryphaios-Session': sessionId } : undefined,
        body: JSON.stringify({ items: titles, sessionId }),
      },
      sessionId,
    ),
    sessionId,
  );
}

async function setItemStatus(
  id: string,
  itemId: string,
  status: ChecklistItemStatus,
  sessionId = sessionStore.activeSessionId,
) {
  return upsert(
    await request(
      `/api/checklists/${id}/items/${itemId}`,
      {
        method: 'PATCH',
        headers: sessionId ? { 'X-Koryphaios-Session': sessionId } : undefined,
        body: JSON.stringify({ status, sessionId }),
      },
      sessionId,
    ),
    sessionId,
  );
}

async function rename(id: string, title: string, sessionId = sessionStore.activeSessionId) {
  return upsert(
    await request(
      `/api/checklists/${id}`,
      { method: 'PATCH', body: JSON.stringify({ title }) },
      sessionId,
    ),
    sessionId,
  );
}

async function setArchived(
  id: string,
  archived: boolean,
  sessionId = sessionStore.activeSessionId,
) {
  return upsert(
    await request(
      `/api/checklists/${id}`,
      { method: 'PATCH', body: JSON.stringify({ archived }) },
      sessionId,
    ),
    sessionId,
  );
}

async function remove(id: string, sessionId = sessionStore.activeSessionId) {
  if (!sessionId) throw new Error('Select a chat before deleting a checklist.');
  const res = await apiFetch(apiUrl(`/api/checklists/${id}`), {
    method: 'DELETE',
    headers: { 'X-Koryphaios-Session': sessionId },
  });
  const data = await res.json().catch(() => null);
  if (!data?.ok) throw new Error(data?.error ?? 'Could not delete checklist');
  checklists = checklists.filter((entry) => entry.id !== id);
  revisions.set(id, ++revision);
}

/** Wrap a mutation so a failed request surfaces its message instead of silently
 *  leaving the list looking like it saved. */
async function guard<T>(run: () => Promise<T>): Promise<T | undefined> {
  try {
    error = '';
    return await run();
  } catch (err: unknown) {
    error = err instanceof Error ? err.message : String(err);
    return undefined;
  }
}

function handleUpdated(payload: { checklist?: Checklist; deletedId?: string; refresh?: boolean }) {
  if (payload.refresh) {
    refreshWatched();
    return;
  }
  if (payload.deletedId) {
    checklists = checklists.filter((entry) => entry.id !== payload.deletedId);
    revisions.set(payload.deletedId, ++revision);
    return;
  }
  // Shared payloads are never broadcast: only an authorized per-chat query
  // confers membership. Private rows carry their originating chat identity.
  if (payload.checklist?.scope === 'session' && payload.checklist.sessionId)
    upsert(payload.checklist, payload.checklist.sessionId);
}

function visibleFor(sessionId: string): Checklist[] {
  if (!sessionId) return [];
  const ids =
    scopeBindings[sessionId] === bindingFor(sessionId) ? (scopeMembers[sessionId] ?? []) : [];
  return checklists.filter((row) =>
    row.scope === 'session'
      ? row.sessionId === sessionId
      : ids.includes(row.id) && (row.scope === 'project' ? !!row.projectPath : !!row.workspacePath),
  );
}

function activeFor(sessionId: string): Checklist[] {
  return visibleFor(sessionId).filter((checklist) => !checklist.archivedAt);
}

export const checklistStore = {
  get checklists() {
    return visibleFor(sessionStore.activeSessionId);
  },
  get loaded() {
    return sessionStore.activeSessionId in scopeMembers;
  },
  get error() {
    return error;
  },
  get visible() {
    return visibleFor(sessionStore.activeSessionId);
  },
  get active() {
    return activeFor(sessionStore.activeSessionId);
  },
  loadedFor(sessionId: string) {
    return sessionId in scopeMembers;
  },
  watchContext,
  visibleFor,
  activeFor,
  get(id: string, sessionId = sessionStore.activeSessionId) {
    return visibleFor(sessionId).find((entry) => entry.id === id);
  },
  progress(checklist: Checklist) {
    return checklistProgress(checklist);
  },
  refresh,
  create: (input: Parameters<typeof create>[0]) => guard(() => create(input)),
  editItems: (id: string, items: Parameters<typeof editItems>[1], sessionId?: string) =>
    guard(() => editItems(id, items, sessionId)),
  addItems: (id: string, titles: string[], sessionId?: string) =>
    guard(() => addItems(id, titles, sessionId)),
  setItemStatus: (id: string, itemId: string, status: ChecklistItemStatus, sessionId?: string) =>
    guard(() => setItemStatus(id, itemId, status, sessionId)),
  rename: (id: string, title: string, sessionId?: string) =>
    guard(() => rename(id, title, sessionId)),
  setArchived: (id: string, archived: boolean, sessionId?: string) =>
    guard(() => setArchived(id, archived, sessionId)),
  remove: (id: string, sessionId?: string) => guard(() => remove(id, sessionId)),
  handleUpdated,
};
