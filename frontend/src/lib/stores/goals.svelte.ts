import type { Goal, GoalScope } from '@koryphaios/shared';
import { apiFetch } from '$lib/api.svelte';
import { apiUrl } from '$lib/utils/api-url';
import { parseProviderModelSelection } from '$lib/utils/model-config';
import { browser } from '$app/environment';
import { sessionStore } from './sessions.svelte';
import { onSessionRemoved, onSessionsRemoved } from './session-removal';

let goals = $state<Goal[]>([]);
let viewSession = $state('');
let loadedSession = $state('');
let selectedGoalIds = $state<Record<string, string>>({});
let requestSequence = 0;
let revision = 0;
const updates = new Map<string, number>();

function selectedId() {
  return selectedGoalIds[sessionStore.activeSessionId] ?? '';
}
function select(id: string, sessionId = sessionStore.activeSessionId) {
  if (sessionId) selectedGoalIds = { ...selectedGoalIds, [sessionId]: id };
}
function visibleGoals() {
  return viewSession === sessionStore.activeSessionId ? goals : [];
}
function scopedHeaders(sessionId: string) {
  if (!sessionId) throw new Error('Open a chat before accessing goals');
  return { 'Content-Type': 'application/json', 'X-Koryphaios-Session': sessionId };
}
function upsert(goal: Goal, sessionId: string) {
  if (sessionId !== sessionStore.activeSessionId) return;
  if (viewSession !== sessionId) {
    goals = [];
    viewSession = sessionId;
  }
  goals = goals.some((g) => g.id === goal.id)
    ? goals.map((g) => (g.id === goal.id ? goal : g))
    : [...goals, goal];
  updates.set(goal.id, ++revision);
}

async function refresh(sessionId = sessionStore.activeSessionId) {
  if (!browser || !sessionId) return;
  const request = ++requestSequence;
  const startedAt = revision;
  const res = await apiFetch(apiUrl('/api/goals'), { headers: scopedHeaders(sessionId) });
  const data = await res.json().catch(() => null);
  if (!data?.ok || request !== requestSequence || sessionStore.activeSessionId !== sessionId)
    return;
  const incoming = (data.data as Goal[]).filter((g) =>
    g.scope === 'session'
      ? g.sessionId === sessionId
      : !!g.ownerUserId && (g.scope === 'project' ? !!g.projectPath : !!g.workspacePath),
  );
  // Shared membership is granted only by the per-chat API, not by a socket
  // payload or a selected goal ID inherited from a different chat.
  const merged = new Map(
    incoming.filter((g) => (updates.get(g.id) ?? 0) <= startedAt).map((g) => [g.id, g]),
  );
  if (viewSession === sessionId) {
    for (const g of goals) if ((updates.get(g.id) ?? 0) > startedAt) merged.set(g.id, g);
  }
  goals = [...merged.values()];
  viewSession = sessionId;
  loadedSession = sessionId;
}

async function create(input: {
  objective: string;
  scope?: GoalScope;
  projectPath?: string;
  sessionId?: string;
  originSessionId?: string;
  planningDepth?: 'minimal' | 'adaptive' | 'structured';
}) {
  const { originSessionId, ...body } = input;
  const sessionId = originSessionId ?? input.sessionId ?? sessionStore.activeSessionId;
  const res = await apiFetch(apiUrl('/api/goals'), {
    method: 'POST',
    headers: scopedHeaders(sessionId),
    body: JSON.stringify({ ...body, scope: body.scope ?? 'session' }),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error ?? 'Could not create goal');
  upsert(data.data, sessionId);
  select(data.data.id, sessionId);
  return data.data as Goal;
}
async function patch(
  id: string,
  input: Omit<Partial<Goal>, 'blocker'> & { blocker?: string | null },
  sessionId = sessionStore.activeSessionId,
) {
  const res = await apiFetch(apiUrl(`/api/goals/${id}`), {
    method: 'PATCH',
    headers: scopedHeaders(sessionId),
    body: JSON.stringify(input),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error ?? 'Could not update goal');
  upsert(data.data, sessionId);
  return data.data as Goal;
}
async function drive(
  id: string,
  options: {
    provider?: string;
    model?: string;
    reasoningLevel?: string;
    instructions?: string;
    sessionId?: string;
  } = {},
) {
  const sessionId = options.sessionId ?? sessionStore.activeSessionId;
  if (!sessionId) throw new Error('Open a chat before driving a goal');
  const model =
    options.model ??
    (browser ? (localStorage.getItem('koryphaios-selected-model') ?? undefined) : undefined);
  const provider = options.provider ?? parseProviderModelSelection(model).provider;
  if (!provider || !model)
    throw new Error('Select a provider model in the composer before driving a goal');
  const res = await apiFetch(apiUrl(`/api/goals/${id}/drive`), {
    method: 'POST',
    headers: scopedHeaders(sessionId),
    body: JSON.stringify({
      sessionId,
      provider,
      model,
      reasoningLevel: options.reasoningLevel,
      instructions: options.instructions,
    }),
  });
  const data = await res.json();
  if (data.data) upsert(data.data, sessionId);
  if (!data.ok) throw new Error(data.error ?? 'Could not drive goal');
  return data;
}
async function completeItem(
  goalId: string,
  itemId: string,
  value: string,
  sessionId = sessionStore.activeSessionId,
) {
  const res = await apiFetch(apiUrl(`/api/goals/${goalId}/checklist/${itemId}/complete`), {
    method: 'POST',
    headers: scopedHeaders(sessionId),
    body: JSON.stringify({ kind: 'check', value }),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error ?? 'Could not record evidence');
  upsert(data.data, sessionId);
  return data.data as Goal;
}
async function finalize(id: string, sessionId = sessionStore.activeSessionId) {
  const res = await apiFetch(apiUrl(`/api/goals/${id}/finalize`), {
    method: 'POST',
    headers: scopedHeaders(sessionId),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error ?? 'Goal is not ready to complete');
  upsert(data.data, sessionId);
  return data.data as Goal;
}
async function lifecycle(
  id: string,
  action: 'pause' | 'resume' | 'stop',
  sessionId = sessionStore.activeSessionId,
) {
  const res = await apiFetch(apiUrl(`/api/goals/${id}/${action}`), {
    method: 'POST',
    headers: scopedHeaders(sessionId),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error ?? `Could not ${action} goal`);
  upsert(data.data, sessionId);
  return data.data as Goal;
}
/** Add, rename, reorder, and delete checks on a goal that has not finished.
 *  Only the plan's shape is sent: the server keeps each surviving check's
 *  status, evidence, and timestamps, so a client cannot forge completion. */
async function editChecklist(
  id: string,
  items: { id?: string; title: string; order?: number; dependsOn?: string[] }[],
  sessionId = sessionStore.activeSessionId,
) {
  const res = await apiFetch(apiUrl(`/api/goals/${id}/checklist`), {
    method: 'PATCH',
    headers: scopedHeaders(sessionId),
    body: JSON.stringify({ items }),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error ?? 'Could not edit the checklist');
  upsert(data.data, sessionId);
  return data.data as Goal;
}
function handleUpdated(payload: { goal?: Goal; deletedId?: string; refresh?: boolean }) {
  if (payload.refresh) {
    scheduleResync();
    return { isNew: false, managerCreated: false };
  }
  if (payload.deletedId) {
    goals = goals.filter((g) => g.id !== payload.deletedId);
    updates.set(payload.deletedId, ++revision);
    if (selectedId() === payload.deletedId) select('');
    return { isNew: false, managerCreated: false };
  }
  const goal = payload.goal;
  // Only private updates are ever serialized with content. Shared goals
  // re-enter through a scoped GET in response to a content-free invalidation.
  if (!goal || goal.scope !== 'session' || goal.sessionId !== sessionStore.activeSessionId)
    return { isNew: false, managerCreated: false };
  const isNew = !visibleGoals().some((g) => g.id === goal.id);
  upsert(goal, goal.sessionId);
  return {
    isNew,
    managerCreated: isNew && goal.activity.some((event) => event.type === 'manager_created'),
  };
}

// Deleting a chat rewrites durable goal rows in the same transaction: goals the
// chat owned are deleted, and goals that merely ran or were linked in it are
// paused and scrubbed of that link. No goals.updated is published for the
// erasure itself, so the client prunes first — otherwise the Goal Mode bubble
// keeps rendering a running goal for a chat that no longer exists — and then
// resyncs so survivors carry the server's post-erasure status and blocker.
let resyncQueued = false;
function scheduleResync(): void {
  if (resyncQueued || !browser) return;
  resyncQueued = true;
  queueMicrotask(() => {
    resyncQueued = false;
    void refresh().catch((err: unknown) => {
      if (import.meta.env.DEV) console.error('goalStore resync failed:', err);
    });
  });
}

function forgetSession(sessionId: string): void {
  delete selectedGoalIds[sessionId];
  goals = goals
    .filter((goal) => goal.sessionId !== sessionId && goal.execution?.sessionId !== sessionId)
    .map((goal) =>
      goal.linkedSessionIds.includes(sessionId)
        ? { ...goal, linkedSessionIds: goal.linkedSessionIds.filter((id) => id !== sessionId) }
        : goal,
    );
  if (!goals.some((goal) => goal.id === selectedId())) select('');
  scheduleResync();
}

onSessionRemoved(forgetSession);
onSessionsRemoved((sessionIds) => {
  for (const id of sessionIds) delete selectedGoalIds[id];
  goals = goals
    .filter((goal) => !goal.sessionId || !sessionIds.has(goal.sessionId))
    .map((goal) => ({
      ...goal,
      linkedSessionIds: goal.linkedSessionIds.filter((id) => !sessionIds.has(id)),
      execution:
        goal.execution && sessionIds.has(goal.execution.sessionId) ? undefined : goal.execution,
    }));
  if (!goals.some((goal) => goal.id === selectedId())) select('');
  scheduleResync();
});

export const goalStore = {
  get goals() {
    return visibleGoals();
  },
  get selectedGoalId() {
    return selectedId();
  },
  set selectedGoalId(value: string) {
    select(value);
  },
  get selectedGoal() {
    return visibleGoals().find((g) => g.id === selectedId());
  },
  get loaded() {
    return !!sessionStore.activeSessionId && loadedSession === sessionStore.activeSessionId;
  },
  refresh,
  create,
  patch,
  drive,
  completeItem,
  finalize,
  pause: (id: string) => lifecycle(id, 'pause'),
  resume: (id: string) => lifecycle(id, 'resume'),
  stop: (id: string) => lifecycle(id, 'stop'),
  editChecklist,
  handleUpdated,
  forgetSession,
};
