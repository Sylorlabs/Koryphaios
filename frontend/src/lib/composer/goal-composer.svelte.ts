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
let pendingGoalCreate: GoalActionRequest | null = null;
let stashListenerInstalled = false;

function installGoalCreateStashListener() {
  if (stashListenerInstalled || typeof window === 'undefined') return;
  stashListenerInstalled = true;
  window.addEventListener('kory:goal-action', (event: Event) => {
    const detail = (event as CustomEvent<GoalActionRequest | string>).detail;
    const request: GoalActionRequest =
      typeof detail === 'string' ? { action: detail as GoalActionRequest['action'] } : detail;
    if (request.action === 'goal_create') pendingGoalCreate = request;
  });
}

installGoalCreateStashListener();

export const goalScopeOptions = [
  { value: 'workspace', label: 'Workspace', description: 'Available from every chat' },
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
export function createGoalComposer() {
  let showComposer = $state(false);
  let objective = $state('');
  let scope = $state<GoalScope>(defaultGoalScope());
  let error = $state('');
  let draftHydratedFor = $state<string | null>(null);
  let draftRecovered = $state(false);
  let inputRef = $state<HTMLInputElement>();
  let draftScope = $derived(
    sessionStore.activeSessionId || `project:${projectStore.currentPath ?? 'workspace'}`,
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
        : defaultGoalScope();
    draftRecovered = hasRecoveredGoal;
  });

  $effect(() => {
    const currentScope = draftScope;
    if (draftHydratedFor !== currentScope) return;
    saveLocalFormDraft('goal-composer', currentScope, { objective, scope });
  });

  $effect(() => {
    const command = (event: Event) => {
      const detail = (event as CustomEvent<GoalActionRequest | string>).detail;
      const request: GoalActionRequest =
        typeof detail === 'string' ? { action: detail as GoalActionRequest['action'] } : detail;
      if (request.action !== 'goal_create') return;
      // Handled live: clear the module stash so a later remount does not
      // replay this request and reopen the panel unbidden.
      pendingGoalCreate = null;
      showComposer = true;
      error = '';
      if (request.objective) objective = request.objective;
      setTimeout(() => inputRef?.focus(), 0);
    };
    window.addEventListener('kory:goal-action', command);
    // Replay a create dispatched before this listener mounted.
    if (pendingGoalCreate) {
      const pending = pendingGoalCreate;
      pendingGoalCreate = null;
      command(new CustomEvent('kory:goal-action', { detail: pending }));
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
      if (scope === 'project' && !projectStore.currentPath)
        throw new Error('Open a project before creating a project goal');
      if (scope === 'session' && !sessionStore.activeSessionId)
        throw new Error('Open a chat before creating a chat goal');
      const goal = await goalStore.create({
        objective: objective.trim(),
        scope,
        projectPath: scope === 'project' ? (projectStore.currentPath ?? undefined) : undefined,
        sessionId: scope === 'session' ? (sessionStore.activeSessionId ?? undefined) : undefined,
        planningDepth: agentSettingsStore.settings.goalPlanningDepth ?? 'adaptive',
      });
      objective = '';
      draftRecovered = false;
      showComposer = false;
      // The new goal surfaces in the Goal Mode bubble directly above the chat.
      goalDisplayStore.update({ composer: true });
      if (agentSettingsStore.settings.automaticGoalDriving) await goalStore.drive(goal.id);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }

  return {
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
