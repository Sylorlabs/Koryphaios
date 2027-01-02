// Interrupted-run resume seam for the composer: when the backend restarted
// mid-run the provider stream cannot be resumed, so the composer offers one
// explicit continuation banner per interrupted run.

import { sessionStore } from '$lib/stores/sessions.svelte';
import { runStateStore } from '$lib/stores/run-state.svelte';

export const RESUME_PROMPT = 'Continue where you left off before Koryphaios restarted.';
const RESTART_INTERRUPTED_REASON = 'backend_restarted_during_active_run';

export type InterruptedRunDeps = {
  sessionId?: () => string;
  isRunning: () => boolean;
  isWaiting: () => boolean;
  value: () => string;
  setValue: (next: string) => void;
  send: () => Promise<void>;
};

export function createInterruptedRun(deps: InterruptedRunDeps) {
  let dismissedRunId = $state<string | null>(null);

  const runId = $derived.by(() => {
    const sid = deps.sessionId?.() ?? sessionStore.activeSessionId;
    if (!sid || deps.isRunning() || deps.isWaiting()) return null;
    if (runStateStore.getTerminalReason(sid) !== RESTART_INTERRUPTED_REASON) return null;
    const id = runStateStore.getRunId(sid);
    return id && id !== dismissedRunId ? id : null;
  });

  async function resume() {
    const draft = deps.value();
    deps.setValue(RESUME_PROMPT);
    await deps.send();
    if (draft.trim() && !deps.value().trim()) deps.setValue(draft);
  }

  function dismiss() {
    dismissedRunId = runId;
  }

  return {
    get runId() {
      return runId;
    },
    resume,
    dismiss,
  };
}

export type InterruptedRun = ReturnType<typeof createInterruptedRun>;
