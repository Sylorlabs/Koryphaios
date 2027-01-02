import { wsStore } from '$lib/stores/websocket.svelte';
import { agentStore } from '$lib/stores/agents.svelte';
import { sessionStore } from '$lib/stores/sessions.svelte';
import { ACTIVE_AGENT_STATUSES } from '$lib/stores/run-state-core';
import { onMount } from 'svelte';
import { isPublicPreview } from '$lib/demo-flags';
import {
  OPEN_AGENT_THREAD_EVENT,
  type AgentThreadNavigation,
} from '$lib/utils/agent-thread-navigation';

export function useAgentRail() {
  let selectedAgentId = $state('');
  // Explicitly opened idle/completed tabs stay attached until their X is used.
  let explicitTabs = $state(new Map<string, Set<string>>());
  const attachedAgentIds = $derived(
    explicitTabs.get(sessionStore.activeSessionId) ?? new Set<string>(),
  );

  function setAttached(sessionId: string, agentId: string, attached: boolean) {
    const next = new Set(explicitTabs.get(sessionId));
    if (attached) next.add(agentId);
    else next.delete(agentId);
    explicitTabs = new Map(explicitTabs).set(sessionId, next);
  }

  let activityAgents = $derived(
    agentStore
      .getSessionAgents(sessionStore.activeSessionId)
      .filter((a) => a.identity.id !== 'kory-manager' && a.identity.role !== 'manager')
      .sort((a, b) => {
        const activeWeight = (status: typeof a.status) =>
          status !== 'done' && status !== 'idle' ? 1 : 0;
        return activeWeight(b.status) - activeWeight(a.status);
      }),
  );

  let sessionAgentChats = $derived(activityAgents.filter((agent) => !agent.closed));

  let selectedAgent = $derived(
    selectedAgentId
      ? (agentStore.getAgent(sessionStore.activeSessionId, selectedAgentId) ?? null)
      : null,
  );

  let selectedAgentFeed = $derived.by(() => {
    const _version = wsStore.agentThreadVersion;
    const sessionId = sessionStore.activeSessionId;
    if (!sessionId || !selectedAgentId) return [];
    return wsStore.getAgentThreadFeed(sessionId, selectedAgentId);
  });

  // Agent-scoped running predicate using the canonical ACTIVE_AGENT_STATUSES
  // set from the run-state reducer — one definition, no drift. The session-
  // level runStateStore.isRunning answers "is the manager loop alive?" and
  // stays true while the manager synthesizes results AFTER a worker finishes.
  // Using it here made the AgentThreadFeed composer show Stop for a completed
  // worker while its WorkerCard showed it as inactive. This predicate answers
  // "is THIS agent still producing?" from the agent's own status.
  // Note: waiting/waiting_user are NOT active — a parked worker shows Send,
  // not Stop, matching the session-level Waiting behavior.
  let selectedAgentIsRunning = $derived(
    !!selectedAgent && ACTIVE_AGENT_STATUSES.has(selectedAgent.status),
  );

  let inputPlaceholder = $derived(
    selectedAgent ? `Steer ${selectedAgent.identity.name} directly…` : "What's the move?",
  );

  let lastLoadedAgentThreadKey = $state('');

  $effect(() => {
    const activeId = sessionStore.activeSessionId;
    const selectedId = selectedAgentId;
    if (isPublicPreview || !activeId || !selectedId) return;
    const key = `${activeId}:${selectedId}`;
    if (key === lastLoadedAgentThreadKey) return;
    lastLoadedAgentThreadKey = key;
    void wsStore.loadAgentThreadMessages(activeId, selectedId);
  });

  $effect(() => {
    if (!selectedAgentId) return;
    const activeId = sessionStore.activeSessionId;
    const exists = sessionAgentChats.some((agent) => agent.identity.id === selectedAgentId);
    if (!activeId || !exists) {
      selectedAgentId = '';
    }
  });

  function clearSelection() {
    selectedAgentId = '';
  }

  function selectAgent(agentId: string) {
    if (isPublicPreview) return;
    const sessionId = sessionStore.activeSessionId;
    if (!sessionId || !activityAgents.some((agent) => agent.identity.id === agentId)) return;
    selectedAgentId = agentId;
    setAttached(sessionId, agentId, true);
    if (sessionStore.activeSessionId) {
      agentStore.reopenAgentCard(sessionStore.activeSessionId, agentId);
      void wsStore.loadAgentThreadMessages(sessionStore.activeSessionId, agentId);
    }
  }

  onMount(() => {
    if (isPublicPreview) return;
    const openThread = (event: Event) => {
      const detail = (event as CustomEvent<AgentThreadNavigation>).detail;
      if (detail?.sessionId !== sessionStore.activeSessionId) return;
      if (!agentStore.getAgent(detail.sessionId, detail.agentId)) return;
      agentStore.reopenAgentCard(detail.sessionId, detail.agentId);
      selectAgent(detail.agentId);
    };
    window.addEventListener(OPEN_AGENT_THREAD_EVENT, openThread);
    return () => window.removeEventListener(OPEN_AGENT_THREAD_EVENT, openThread);
  });

  /** Close/hide the rail tab only. Running agents keep working and stay
   * visible in Activity and delegation history. Stop remains an explicit action. */
  async function closeAgent(agentId: string): Promise<void> {
    if (isPublicPreview) return;
    const sessionId = sessionStore.activeSessionId;
    const agent = agentStore.getAgent(sessionId, agentId);
    if (!agent) return;
    setAttached(sessionId, agentId, false);
    agentStore.closeAgentCard(sessionId, agentId);
    if (sessionId === sessionStore.activeSessionId && selectedAgentId === agentId) clearSelection();
  }

  async function stopAgent(agentId: string): Promise<void> {
    if (isPublicPreview) throw new Error('Subagent controls are available in the desktop app.');
    const sessionId = sessionStore.activeSessionId;
    if (!sessionId || !activityAgents.some((agent) => agent.identity.id === agentId))
      throw new Error('The subagent does not belong to this chat.');
    await wsStore.cancelAgent(sessionId, agentId);
  }

  async function closeAllAgents(): Promise<void> {
    // Hide a snapshot of visible tabs; no cancellation is issued.
    for (const agent of [...sessionAgentChats]) {
      await closeAgent(agent.identity.id);
    }
  }

  return {
    get selectedAgentId() {
      return selectedAgentId;
    },
    set selectedAgentId(value: string) {
      selectedAgentId = isPublicPreview ? '' : value;
    },
    get activityAgents() {
      return activityAgents;
    },
    get sessionAgentChats() {
      return sessionAgentChats;
    },
    get selectedAgent() {
      return selectedAgent;
    },
    get selectedAgentFeed() {
      return selectedAgentFeed;
    },
    get selectedAgentIsRunning() {
      return selectedAgentIsRunning;
    },
    get closingAgentIds() {
      return new Set<string>();
    },
    get inputPlaceholder() {
      return inputPlaceholder;
    },
    get sessionId() {
      return sessionStore.activeSessionId;
    },
    get attachedAgentIds() {
      return attachedAgentIds;
    },
    stopAgent,
    clearSelection,
    selectAgent,
    closeAgent,
    closeAllAgents,
  };
}

export type AgentRailState = ReturnType<typeof useAgentRail>;
