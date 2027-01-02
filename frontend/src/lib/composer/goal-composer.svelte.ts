import { sessionStore } from '$lib/stores/sessions.svelte';
import { projectStore } from '$lib/stores/project.svelte';
import { goalStore } from '$lib/stores/goals.svelte';
import { goalDisplayStore } from '$lib/stores/goal-display.svelte';
import { agentSettingsStore } from '$lib/stores/agent-settings.svelte';
import { loadLocalFormDraft, saveLocalFormDraft } from '$lib/utils/local-form-drafts';
import type { GoalScope } from '@koryphaios/shared';
import type { GoalActionRequest } from '$lib/utils/goal-actions';

/**
 * Latest unhandled `goal_create` request, stashed at module level so a
 * dispatch fired before the composer's listener mounts (cold start, tab
 * switch) is replayed on mount instead of lost. The composer's live handler
 * CLEARS this stash when it handles an event — it must never set it, or a
 * later remount would spontaneously reopen the goal panel (phantom replay).
 */
const pendingGoalCreates = new Map<string, GoalActionRequest>();
let stashListenerInstalled = false;

function installGoalCreateStashListener() {
  if (stashListenerInstalled || typeof window === 'undefined') return;
  stashListenerInstalled = true;
  window.addEventListener('kory:goal-action', (event: Event) => {
    const detail = (event as CustomEvent<GoalActionRequest | string>).detail;
    const request: GoalActionRequest =
      typeof detail === 'string' ? { action: detail as GoalActionRequest['action'] } : detail;
    if (request.action === 'goal_create') {
      const sessionId = request.sessionId ?? sessionStore.activeSessionId;
      if (sessionId) pendingGoalCreates.set(sessionId, { ...request, sessionId });
    }
  });
}

installGoalCreateStashListener();

export const goalScopeOptions = [
  { value: 'workspace', label: 'Workspace', description: 'Available in the registered workspace' },
  { value: 'project', label: 'Project', description: 'Restricted to this project' },
  { value: 'session', label: 'This chat', description: 'Restricted to the active chat' },
];

const defaultGoalScope = (): GoalScope =>
  sessionStore.activeSessionId ? 'session' : projectStore.currentPath ? 'project' : 'workspace';

/**
 * The new-goal panel that lives inside the composer card. Owns the objective
 * field, scope select, per-chat draft persistence and the `kory:goal-action`
 * event the more-actions menu and palette dispatch to open it.
 */
export function createGoalComposer(
  resolveSessionId: () => string = () => sessionStore.activeSessionId,
  resolveModel: () => string | undefined = () => undefined,
) {
  const defaultScope = (): GoalScope =>
    resolveSessionId() ? 'session' : projectStore.currentPath ? 'project' : 'workspace';
  let showComposer = $state(false);
  let objective = $state('');
  let scope = $state<GoalScope>(defaultScope());
  let error = $state('');
  let draftHydratedFor = $state<string | null>(null);
  let draftRecovered = $state(false);
  let inputRef = $state<HTMLInputElement>();
  let draftScope = $derived(
    resolveSessionId() || `project:${projectStore.currentPath ?? 'workspace'}`,
  );

  $effect(() => {
    const nextScope = draftScope;
    if (draftHydratedFor === nextScope) return;
    if (draftHydratedFor !== null) {
      saveLocalFormDraft('goal-composer', draftHydratedFor, {
        objective,
        scope,
      });
    }
    const recovered = loadLocalFormDraft('goal-composer', nextScope);
    const hasRecoveredGoal = Boolean(recovered.objective?.trim());
    draftHydratedFor = nextScope;
    objective = recovered.objective || '';
    scope =
      hasRecoveredGoal &&
      (recovered.scope === 'workspace' ||
        recovered.scope === 'project' ||
        recovered.scope === 'session')
        ? recovered.scope
        : defaultScope();
    draftRecovered = hasRecoveredGoal;
  });

  $effect(() => {
    const currentScope = draftScope;
    if (draftHydratedFor !== currentScope) return;
    saveLocalFormDraft('goal-composer', currentScope, { objective, scope });
  });

  function openRequest(request: GoalActionRequest) {
    showComposer = true;
    error = '';
    if (request.objective) objective = request.objective;
    setTimeout(() => inputRef?.focus(), 0);
  }

  $effect(() => {
    const owner = resolveSessionId();
    const command = (event: Event) => {
      const detail = (event as CustomEvent<GoalActionRequest | string>).detail;
      const request: GoalActionRequest =
        typeof detail === 'string' ? { action: detail as GoalActionRequest['action'] } : detail;
      const target = request.sessionId ?? sessionStore.activeSessionId;
      if (request.action !== 'goal_create' || !owner || target !== owner || event.defaultPrevented)
        return;
      event.preventDefault();
      pendingGoalCreates.delete(owner);
      openRequest(request);
    };
    window.addEventListener('kory:goal-action', command);
    const pending = pendingGoalCreates.get(owner);
    if (pending) {
      pendingGoalCreates.delete(owner);
      openRequest(pending);
    }
    return () => window.removeEventListener('kory:goal-action', command);
  });

  function toggle() {
    showComposer = !showComposer;
    error = '';
    if (showComposer) setTimeout(() => inputRef?.focus(), 0);
  }

  function close() {
    showComposer = false;
  }

  async function create() {
    try {
      error = '';
      if (!objective.trim()) {
        inputRef?.focus();
        return;
      }
      const sessionId = resolveSessionId();
      const projectPath =
        sessionStore.sessions?.find((session) => session.id === sessionId)?.workingDirectory ??
        (sessionId === sessionStore.activeSessionId
          ? (projectStore.currentPath ?? undefined)
          : undefined);
      if (scope === 'project' && !projectPath)
        throw new Error('Open a project before creating a project goal');
      if (scope === 'session' && !resolveSessionId())
        throw new Error('Open a chat before creating a chat goal');
      const goal = await goalStore.create({
        objective: objective.trim(),
        scope,
        originSessionId: sessionId,
        sessionId: scope === 'session' ? sessionId || undefined : undefined,
        planningDepth: agentSettingsStore.settings.goalPlanningDepth ?? 'adaptive',
      });
      objective = '';
      draftRecovered = false;
      showComposer = false;
      // The new goal surfaces in the Goal Mode bubble directly above the chat.
      goalDisplayStore.update({ composer: true });
      if (agentSettingsStore.settings.automaticGoalDriving && sessionId) {
        // A side chat must not pick the main chat's provider or execution lane.
        const model = resolveModel();
        if (model) await goalStore.drive(goal.id, { sessionId, model });
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }

  return {
    openRequest,
    get showComposer() {
      return showComposer;
    },
    set showComposer(next: boolean) {
      showComposer = next;
    },
    get objective() {
      return objective;
    },
    set objective(next: string) {
      objective = next;
    },
    get scope() {
      return scope;
    },
    set scope(next: GoalScope) {
      scope = next;
    },
    get error() {
      return error;
    },
    get draftRecovered() {
      return draftRecovered;
    },
    get inputRef() {
      return inputRef;
    },
    set inputRef(next: HTMLInputElement | undefined) {
      inputRef = next;
    },
    toggle,
    close,
    create,
  };
}

export type GoalComposer = ReturnType<typeof createGoalComposer>;
