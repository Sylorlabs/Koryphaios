<script lang="ts">
  import { base as appBase } from '$app/paths';
  import { sendNoteTarget } from '$lib/utils/note-target-handoff';
  import { onMount, tick, untrack } from 'svelte';
  import type { NoteLinkTarget } from '$lib/utils/kory-link-favicon';
  import { wsStore } from '$lib/stores/websocket.svelte';
  import { feedStore } from '$lib/stores/feed.svelte';
  import { agentStore } from '$lib/stores/agents.svelte';
  import { runningWorkers } from '$lib/utils/running-workers';
  import { theme } from '$lib/stores/theme.svelte';
  import { sessionStore } from '$lib/stores/sessions.svelte';
  import {
    projectStore,
    projectDisplayName,
    type WorkspaceNavigationSnapshot,
  } from '$lib/stores/project.svelte';
  import { sameProjectPath } from '$lib/utils/project-path';
  import { createWorkspaceController } from '$lib/utils/workspace-controller.svelte';
  import { authStore } from '$lib/stores/auth.svelte';
  import { isDemoMode, isFullDemo, isGuidedDemo, isPublicPreview } from '$lib/demo.svelte';
  import {
    PUBLIC_PREVIEW_MODEL,
    PUBLIC_PREVIEW_NOTICE,
    PUBLIC_PREVIEW_REASONING,
  } from '$lib/demo-flags';
  import { publicPreview } from '$lib/public-preview.svelte';
  import { appStore } from '$lib/stores/app.svelte';
  import { toastStore } from '$lib/stores/toast.svelte';
  import { onRealtimeEvent } from '$lib/stores/realtime-bus';
  import { apiFetch } from '$lib/api.svelte';
  import { apiUrl } from '$lib/utils/api-url';
  import ManagerFeed from '$lib/components/ManagerFeed.svelte';
  import ChatHeader from '$lib/components/ChatHeader.svelte';
  import ForkLineageBar from '$lib/components/ForkLineageBar.svelte';
  import PendingResumeBanner from '$lib/components/PendingResumeBanner.svelte';
  import { checklistStore } from '$lib/stores/checklists.svelte';
  import { useWorkspaceTabs, workspacePlan, requestsPlanOpen, sessionPlanFeed } from '$lib/components/shell/workspace-tabs.svelte';
  import { isSampleWorkspace } from '$lib/public-preview-ui';
  import AgentThreadFeed from '$lib/components/AgentThreadFeed.svelte';
  import CommandInput from '$lib/components/CommandInput.svelte';
  import ProjectMailbox from '$lib/components/ProjectMailbox.svelte';
  import SteeringStatus from '$lib/components/SteeringStatus.svelte';
  import { computerUseLive } from '$lib/stores/computer-use-live.svelte';
  import ComputerUseLive from '$lib/components/ComputerUseLive.svelte';
  import ContextCacheBar from '$lib/components/ContextCacheBar.svelte';
  import { createComposerWiring } from '$lib/page/composer-wiring.svelte';
  import { createProjectActions } from '$lib/page/project-actions.svelte';
  import { createMenuActions } from '$lib/page/menu-actions.svelte';
  import { createSendOrchestrator } from '$lib/page/send-orchestrator.svelte';
  import NextStepCard from '$lib/components/NextStepCard.svelte';
  import DiffEditor from '$lib/components/DiffEditor.svelte';
  import type { ChatFindingInput } from '@koryphaios/shared';
  import PermissionDialog from '$lib/components/PermissionDialog.svelte';
  import QuestionCard from '$lib/components/QuestionCard.svelte';
  import RewindDialog from '$lib/components/RewindDialog.svelte';
  import SaveFindingDialog from '$lib/components/SaveFindingDialog.svelte';
  import GitConflictDialog from '$lib/components/GitConflictDialog.svelte';
  import TimeTravelPanel from '$lib/components/TimeTravelPanel.svelte';

  import OnboardingWalkthrough from '$lib/components/OnboardingWalkthrough.svelte';
  import { onboardingStore } from '$lib/stores/onboarding.svelte';
  import ToastContainer from '$lib/components/ToastContainer.svelte';
  import CommandPalette from '$lib/components/CommandPalette.svelte';
  import WorkflowPanel from '$lib/components/WorkflowPanel.svelte';
  import MenuBar from '$lib/components/MenuBar.svelte';
  import ThemePickerModal from '$lib/components/ThemePickerModal.svelte';
  import BackgroundShells from '$lib/components/BackgroundShells.svelte';
  import BottomPanel from '$lib/components/BottomPanel.svelte';
  import { bottomPanelStore } from '$lib/stores/bottom-panel.svelte';
  import AppShell from '$lib/components/shell/AppShell.svelte';
  import PanelErrorBoundary from '$lib/components/PanelErrorBoundary.svelte';
  import ScopedErrorBoundary from '$lib/components/ScopedErrorBoundary.svelte';
  import AgentRail from '$lib/components/shell/AgentRail.svelte';
  import { useAgentRail } from '$lib/components/shell/useAgentRail.svelte';
  import { useSessionSync } from '$lib/hooks/useSessionSync.svelte';
  import { shortcutStore } from '$lib/stores/shortcuts.svelte';
  import { gitStore } from '$lib/stores/git.svelte';
  import { notesStore } from '$lib/stores/notes.svelte';
  import { collaborationStore } from '$lib/stores/collaboration.svelte';
  import AlertTriangle from 'lucide-svelte/icons/alert-triangle';
  import FolderOpen from 'lucide-svelte/icons/folder-open';
  import FolderPlus from 'lucide-svelte/icons/folder-plus';
  import Clock from 'lucide-svelte/icons/clock';
  import X from 'lucide-svelte/icons/x';
  import TeamWorkspace from '$lib/components/TeamWorkspace.svelte';
  import WorkspaceNewChat from '$lib/components/WorkspaceNewChat.svelte';
  import DeviceNewChat from '$lib/components/DeviceNewChat.svelte';
  import Monitor from 'lucide-svelte/icons/monitor';
  import { linkedTarget, workspaceTarget } from '$lib/stores/sidebar-identity.svelte';
  import SidebarIdentityIcon from '$lib/components/SidebarIdentityIcon.svelte';
  import { deviceStore } from '$lib/stores/devices.svelte';
  import { computeNodesStore } from '$lib/stores/compute-nodes.svelte';
  import { visibleInterval } from '$lib/utils/visible-interval';
  import {
    parseRecentProjects,
    pruneRecentProjects,
    insertPromptTemplate,
  } from '$lib/utils/projectManager';
  import { loadLastSessionId } from '$lib/stores/navigation-preferences';
  import { previewPreferenceStorage } from '$lib/utils/preview-preference-storage';
  import { registerEligibleEscape } from '$lib/utils/double-escape';
  import {
    implementationPrompt,
    latestPlanText,
    originalPlanRequest,
    validatePlanReadiness,
  } from '$lib/utils/plan-handoff';
  import { runStateStore } from '$lib/stores/run-state.svelte';
  import { agentSettingsStore } from '$lib/stores/agent-settings.svelte';
  import { type SettingsTab } from '$lib/utils/settings-catalog';
  import { voiceConductor } from '$lib/voice-conductor/conductor.svelte';
  import { OPEN_PANEL_EVENT } from '$lib/voice-conductor/store-actions';

  let showSettings = $state(false);
  // Lazy-loaded on first open: the drawer plus its nested settings surfaces
  // (AgentSettings, editors, dashboards) are ~600 KB of the page bundle that
  // cold-start users pay for even though the drawer starts closed. The chunk
  // is prefetched on idle after boot, so first open is usually instant while
  // the initial parse cost drops off the critical path.
  let settingsDrawerComponent = $state<
    (typeof import('$lib/components/SettingsDrawer.svelte'))['default'] | null
  >(null);
  let settingsDrawerLoading = false;
  function loadSettingsDrawer(): void {
    if (settingsDrawerComponent || settingsDrawerLoading) return;
    settingsDrawerLoading = true;
    void import('$lib/components/SettingsDrawer.svelte')
      .then((module) => {
        settingsDrawerComponent = module.default;
      })
      .catch(() => {
        // A failed chunk load must not wedge the settings entry point
        // forever — the next open attempt retries the import.
        settingsDrawerLoading = false;
      });
  }
  const showOnboarding = $derived(
    !isDemoMode && authStore.isAuthenticated && onboardingStore.shouldShow,
  );

  /** Nothing is set up yet: no project, no workspace, no chat.
   *
   *  A fresh install opens on the start window alone. The composer dock — the
   *  context bar, the input, the send controls — would be a dead end there
   *  (there is no project to run in and nothing to attach), so it stays hidden
   *  until a project is shown, then returns exactly as before. */
  // The open local chat, for the chat header (fork lineage, menu, pending resume).
  const activeChatSession = $derived(
    sessionStore.sessions.find((session) => session.id === sessionStore.activeSessionId) ?? null,
  );
  const startWindowOnly = $derived(
    !projectStore.currentPath &&
      !projectStore.workspaceRoot &&
      projectStore.workspaceProjects.length === 0 &&
      sessionStore.sessions.length === 0,
  );
  let showAgents = $state(false);
  let agentsDismissed = $state(false);
  let showSidebar = $state(true);
  let showNotes = $state(false);
  // The terminal and pull request panel are local-only and scoped to one chat.
  const canShowBottomPanel = $derived(
    !isDemoMode &&
      !collaborationStore.activeJoinedSession &&
      !deviceStore.activeChat &&
      !!sessionStore.activeSessionId &&
      !sessionStore.activeSessionId.startsWith('linked-'),
  );
  const activeSessionHasIsolatedCheckout = $derived(
    !!sessionStore.sessions.find((item) => item.id === sessionStore.activeSessionId)?.gitWorkspace
      ?.path,
  );
  let saveFinding = $state<ChatFindingInput | null>(null);
  let showSidebarBeforeZen = $state(true);
  let showAgentsBeforeZen = $state(false);
  let showCommandPalette = $state(false);
  let showThemeQuickMenu = $state(false);
  let showTimeTravel = $state(false);
  let showWorkflows = $state(false);
  let showGitConflicts = $state(false);
  let lastConflictRevision = $state(0);
  let workflowTask = $state('');
  let workflowSessionId = $state('');
  let workflowHostSessionId = $state('');
  let activeWorkflow = $state<
    { name: string; stage: string; status: string; task: string } | undefined
  >();
  let lastIdleEscapeAt = 0;
  let zenMode = $state(false);
  let settingsInitialTab = $state<SettingsTab | undefined>(undefined);
  let settingsInitialAgentSection = $state<'permissions' | undefined>(undefined);
  let inputRef = $state<HTMLTextAreaElement>();
  let projectFileInput = $state<HTMLInputElement>();
  let projectFolderInput = $state<HTMLInputElement>();
  let composerDraft = $state('');
  let interactionMode = $derived(
    sessionStore.sessions.find((session) => session.id === sessionStore.activeSessionId)
      ?.interactionMode ?? 'act',
  );
  const planFeed = $derived(
    feedStore.sessionId === sessionStore.activeSessionId && !wsStore.isLoadingSession
      ? sessionPlanFeed(wsStore.feed, sessionStore.activeSessionId, activeChatSession?.forkedAt)
      : [],
  );
  const currentPlanText = $derived(latestPlanText(planFeed));
  const planReady = $derived(validatePlanReadiness(currentPlanText).ready);
  let currentProjectContent = $state('');
  let composerProjectFiles = $state<string[]>([]);
  const agentRail = useAgentRail();
  let panelCompact = $state(false);
  let addMenuOpen = $state(false);
  const hasWorkspace = $derived(canShowBottomPanel && !!activeChatSession);
  const sampleWorkspace = $derived(
    isPublicPreview && !!activeChatSession && !deviceStore.activeChat &&
      !collaborationStore.activeJoinedSession &&
      isSampleWorkspace(projectStore.currentPath, sessionStore.activeSessionId),
  );
  const planEntry = $derived(
    hasWorkspace || sampleWorkspace ? workspacePlan(planFeed, interactionMode === 'plan') : undefined,
  );
  const sessionChecklist = $derived(
    checklistStore.active.find((list) => list.sessionId === sessionStore.activeSessionId),
  );
  const tabs = useWorkspaceTabs(
    agentRail,
    () => (hasWorkspace || sampleWorkspace ? sessionStore.activeSessionId : ''),
    () => planEntry?.id || sessionChecklist?.id || (interactionMode === 'plan' ? 'planning' : ''),
    () => isPublicPreview ? Promise.resolve(null) : sessionStore.createSideChat(sessionStore.activeSessionId),
    (kind) => {
      if (kind === 'terminal' || kind === 'changes') bottomPanelStore.hide();
    },
    () => interactionMode === 'plan' && !zenMode && !showNotes && !deviceStore.activeChat && !collaborationStore.activeJoinedSession && requestsPlanOpen(planEntry) && planFeed.findLast((entry) => entry.type === 'content' && !entry.userHidden && entry.agentId !== 'user')?.id === planEntry?.id ? planEntry!.id : '',
    {
      storage: () => !isDemoMode && !isPublicPreview && !deviceStore.activeChat && !collaborationStore.activeJoinedSession && typeof window !== 'undefined' ? window.localStorage : undefined,
      ownsChild: (parentId, childId) => sessionStore.sessions.some((child) => child.id === childId && child.forkedFromSessionId === parentId && child.archivedAt === undefined),
    },
  );
  const notesScreenVisible = $derived(
    notesStore.settings.enabled &&
      showNotes &&
      !collaborationStore.activeJoinedSession &&
      !deviceStore.activeChat,
  );
  const workspaceVisible = $derived((hasWorkspace || sampleWorkspace) && !zenMode && !notesScreenVisible);
  $effect(() => {
    if (showWorkflows && workflowHostSessionId &&
      (workflowHostSessionId !== sessionStore.activeSessionId ||
       (workflowSessionId !== workflowHostSessionId && tabs.selected?.chatId !== workflowSessionId))) {
      showWorkflows = false;
      workflowSessionId = '';
      workflowHostSessionId = '';
    }
  });
  const agentInPanel = $derived(hasWorkspace && workspaceVisible && !!agentRail.selectedAgent);

  // The bottom drawer and a tab must never attach two terminals to one PTY.
  $effect(() => {
    if (
      tabs.selected?.kind === 'terminal' &&
      bottomPanelStore.open &&
      bottomPanelStore.view === 'terminal'
    ) {
      tabs.main();
    }
  });

  // Older releases persisted a dock view. Retire it into this chat's workspace
  // once so opening the app cannot attach the same PTY in two places.
  $effect(() => {
    if (!hasWorkspace || !bottomPanelStore.open) return;
    const view = bottomPanelStore.view;
    untrack(() => {
      bottomPanelStore.hide();
      if (view === 'terminal') void tabs.open('terminal');
      else tabs.openChanges('pull-request');
    });
  });

  function openAdvancedGit(id: string) {
    if (!hasWorkspace || !id || id !== sessionStore.activeSessionId) return;
    if (zenMode) toggleZenMode();
    showNotes = false;
    void tabs.open('changes');
  }

  async function approvePlan() {
    const session = activeChatSession;
    if (!session || !planReady || agentRail.selectedAgentId) return;
    const objective = originalPlanRequest(planFeed, session.title);
    const plan = currentPlanText;
    if (!(await sessionStore.setInteractionMode(session.id, 'act'))) return;
    if (session.id !== sessionStore.activeSessionId || agentRail.selectedAgentId) return;
    const accepted = await send.send(
      implementationPrompt(objective, plan),
      activeComposerModel || undefined,
    );
    if (accepted && session.id === sessionStore.activeSessionId && tabs.selected?.kind === 'plan') {
      tabs.main();
    }
  }

  /**
   * Record an agent-authored next-step reply in place: the message is saved and
   * shown, but no turn starts, so there is nothing to answer later. The backend
   * holds the session mutation barrier, so this refuses while work is live.
   */
  async function nextStepAutoReply(sessionId: string, content: string): Promise<boolean> {
    if (!sessionId || isDemoMode) return false;
    try {
      const res = await apiFetch(apiUrl('/api/messages/auto-reply'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          content,
          model: activeComposerModel || 'kory',
        }),
      });
      return res.ok;
    } catch (err: unknown) {
      console.warn('Failed to record next-step reply:', err);
      return false;
    }
  }

  async function refreshActiveWorkflow() {
    const sessionId = sessionStore.activeSessionId;
    if (!sessionId || isDemoMode) {
      activeWorkflow = undefined;
      return;
    }
    try {
      const res = await apiFetch(
        apiUrl(`/api/agent/workflows?sessionId=${encodeURIComponent(sessionId)}`),
      );
      const data = await res.json();
      const run = data?.data?.runs?.find(
        (item: any) => item.status === 'running' || item.status === 'blocked',
      );
      const definition = data?.data?.definitions?.find((item: any) => item.id === run?.workflowId);
      const stage = definition?.stages?.[run?.stageIndex];
      activeWorkflow =
        run && definition
          ? {
              name: definition.name,
              stage: stage?.label ?? 'Complete',
              status: run.status,
              task: run.task,
            }
          : undefined;
    } catch (err: unknown) {
      console.warn(
        'Failed to refresh active workflow:',
        err instanceof Error ? err.message : String(err),
      );
      activeWorkflow = undefined;
    }
  }

  $effect(() => {
    void refreshActiveWorkflow();
  });

  // Browser and native indicators remain available when the chat pane is hidden.
  onMount(() => {
    const showFile = (event: Event) => {
      const { sessionId, file } = (event as CustomEvent<{ sessionId: string; file: File }>).detail ?? {};
      if (!hasWorkspace || !sessionId || sessionId !== sessionStore.activeSessionId || !(file instanceof File)) return;
      if (zenMode) toggleZenMode();
      showNotes = false;
      tabs.openFiles([file]);
    };
    window.addEventListener('kory:workspace-file-preview', showFile);
    return () => window.removeEventListener('kory:workspace-file-preview', showFile);
  });
  onMount(() => computerUseLive.start());
  onMount(() =>
    onRealtimeEvent('session.computer_use_open', ({ replayed }) => {
      if (!replayed && '__TAURI_INTERNALS__' in window) void computerUseLive.refresh();
    }),
  );
  $effect(() => {
    if ('__TAURI_INTERNALS__' in window) void computerUseLive.setAccent(theme.currentAccent.main);
  });

  onMount(() =>
    onRealtimeEvent('session.provider_setup', ({ sessionId, payload, replayed }) => {
      if (!sessionId || replayed || sessionId.startsWith('linked-')) return;
      const canOpen = () => sessionId === sessionStore.activeSessionId && !showSettings;
      if (!canOpen()) return;
      void import('$lib/components/settings/providers/providers-pane-state.svelte')
        .then(({ providersPane }) => {
          if (!canOpen()) return;
          if (!providersPane.prepareCustomProvider(payload)) {
            toastStore.info('Open Providers to finish or close your existing draft.');
            return;
          }
          settingsInitialTab = 'providers';
          settingsInitialAgentSection = undefined;
          showSettings = true;
        })
        .catch(() => toastStore.error('Open Providers in Settings to finish setup.'));
    }),
  );

  $effect(() => {
    if (showSettings) loadSettingsDrawer();
  });

  $effect(() => {
    const revision = gitStore.state.conflictRevision;
    if (revision <= lastConflictRevision) return;
    lastConflictRevision = revision;
    showGitConflicts = gitStore.state.conflicts.length > 0;
  });

  useSessionSync({
    // Both demo variants are served by the in-memory API shim. This keeps the
    // guided sample's four workflows independently navigable.
    disabled: false,
    onActiveSessionChange: () => {
      agentRail.selectedAgentId = '';
      // Finalize or stop a simulated turn left running in the prior session.
      if (isDemoMode) void import('$lib/demo.svelte').then((m) => m.demoOnSessionSwitch());
    },
  });

  // Active composer model (bound from CommandInput) so we can surface the
  // active CLI provider's own /commands in the slash picker. The model itself
  // is chat-scoped inside CommandInput; worker tabs pin it via forcedModel.
  let activeComposerModel = $state<string>('');
  let activeComposerReasoning = $state<string>('');
  // Composer-side effects (cache prewarm while typing, native CLI commands,
  // merged slash list) live in the composer-wiring composable.
  const composerWiring = createComposerWiring({
    model: () => activeComposerModel,
    reasoningLevel: () => activeComposerReasoning,
    interactionMode: () => interactionMode,
    composerDraft: () => composerDraft,
  });

  const linkedMachine = $derived.by(() => {
    const chat = deviceStore.activeChat;
    if (!chat) return null;
    const peer = deviceStore.status?.peers.find((item) => item.id === chat.deviceId);
    return peer ? linkedTarget(peer) : null;
  });

  const LAYOUT_PREFS_KEY = 'koryphaios-layout-prefs';

  // Discover machines once for both sidebar layouts, including when there is
  // no open chat (and therefore no composer). Pairing updates both stores directly.
  $effect(() => {
    if (isDemoMode || !authStore.isAuthenticated) return;
    untrack(() => {
      void computeNodesStore.load();
      void deviceStore.load(true);
    });
    return visibleInterval(async () => {
      await Promise.all([
        deviceStore.load(true),
        !computeNodesStore.loading && computeNodesStore.pairedNodes().length
          ? computeNodesStore.load()
          : undefined,
      ]);
    }, 30_000);
  });

  onMount(() => {
    const cleanupTheme = theme.init();
    // Warm the settings chunk off the critical path: by the time the user
    // opens the drawer it is usually already parsed, yet cold start never
    // pays for it.
    const prefetchSettings = () => loadSettingsDrawer();
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(prefetchSettings, { timeout: 4_000 });
    } else {
      setTimeout(prefetchSettings, 2_000);
    }
    if (!isDemoMode) {
      appStore.initialize(authStore, sessionStore).then(async () => {
        await refreshWorkspaceNavigation({ restoreFromActiveSession: true });
        if (authStore.isAuthenticated) {
          wsStore.connect();
        }
        if (projectStore.currentPath) {
          void refreshComposerFileMentions();
        }
        if (authStore.isAuthenticated && !sessionStore.activeSessionId) {
          const path = projectStore.currentPath;
          if (path) {
            const existing = sessionStore.sessionsForProject(path);
            if (existing.length > 0) {
              const latest = existing.reduce((a, b) => (a.updatedAt >= b.updatedAt ? a : b));
              sessionStore.activeSessionId = latest.id;
            }
          }
        }
        // Host controls and pending approvals are backed by the collaboration
        // record, not the renderer. Rehydrate them after session selection so
        // a normal desktop reload does not strand an active team host.
        if (authStore.isAuthenticated && sessionStore.activeSessionId) {
          await collaborationStore.restore(sessionStore.activeSessionId);
        }
      });
      void notesStore.fetchSettings();
    } else {
      // The browser trial intentionally has no desktop app bootstrap or
      // websocket. It still loads virtual workspace mentions so Goal Mode is
      // discoverable.
      void refreshComposerFileMentions();
      void notesStore.fetchSettings();
    }
    // Prune recent projects whose folder no longer exists (fire-and-forget;
    // onMount cannot be async because it returns a cleanup function).
    void pruneRecentProjects(parseRecentProjects()).then((pruned) => {
      projects.recent = pruned;
    });
    loadLayoutPrefs();

    window.addEventListener('keydown', handleGlobalKeydown);

    // Mount Notes before handing navigation to its unsaved draft guard.
    const handleOpenNote = async (e: Event) => {
      if (!notesStore.settings.enabled) {
        toastStore.error('Enable Notes in Settings to open note links.');
        return;
      }
      const target = (e as CustomEvent<NoteLinkTarget>).detail;
      if (!target) return;
      const project = projectStore.currentPath;
      showNotes = true;
      await tick();
      if (project !== projectStore.currentPath) return;
      sendNoteTarget(target);
    };
    window.addEventListener('open-note', handleOpenNote);

    const handleOpenNotesGraph = () => {
      if (!notesStore.settings.enabled) return;
      showNotes = true;
    };
    window.addEventListener('open-notes-graph', handleOpenNotesGraph);
    window.addEventListener('open-project-notes', handleOpenNotesGraph);
    const handleKnowledgeSettings = (event: Event) => {
      const destination = (event as CustomEvent).detail;
      if (!['notes', 'memory', 'skills'].includes(destination)) return;
      settingsInitialTab = destination;
      showSettings = true;
    };
    window.addEventListener('open-knowledge-settings', handleKnowledgeSettings);
    const handleNotesAskAgent = (event: Event) => {
      const prompt = (event as CustomEvent<{ prompt?: string }>).detail?.prompt;
      if (!prompt) return;
      showNotes = false;
      // Populate the composer for review; never submit or spend tokens silently.
      void import('svelte')
        .then(({ tick }) => tick())
        .then(() => {
          if (!inputRef) return;
          inputRef.value = prompt;
          inputRef.dispatchEvent(new Event('input', { bubbles: true }));
          inputRef.focus();
        });
    };
    window.addEventListener('kory-notes-ask-agent', handleNotesAskAgent);
    const handleNotesSaveFinding = (event: Event) => {
      const detail = (event as CustomEvent<ChatFindingInput>).detail;
      if (!detail?.title || !detail.body || !detail.source?.sessionId) return;
      saveFinding = detail;
    };
    window.addEventListener('kory-notes-save-finding', handleNotesSaveFinding);
    const handleOpenTeamSettings = () => {
      collaborationStore.requestTeamSettings();
      showSettings = true;
    };
    window.addEventListener('open-team-settings', handleOpenTeamSettings);
    const handleOpenProviderAccountSettings = () => {
      showSettings = true;
    };
    window.addEventListener('open-provider-account-settings', handleOpenProviderAccountSettings);

    const handleFocusInput = () => inputRef?.focus();
    window.addEventListener('kory:focus-input', handleFocusInput);

    const handleCloseSettings = () => {
      showSettings = false;
      settingsInitialTab = undefined;
      settingsInitialAgentSection = undefined;
    };
    window.addEventListener('kory:close-settings', handleCloseSettings);

    const handleHomePreset = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          provider?: string;
          model?: string;
          reasoning?: string;
          permission?: string;
        }>
      ).detail;
      if (detail?.provider && detail.model)
        activeComposerModel = `${detail.provider}:${detail.model}`;
      if (detail?.reasoning) activeComposerReasoning = detail.reasoning;
      if (
        detail?.permission &&
        ['yolo', 'guarded', 'edits', 'ask', 'custom'].includes(detail.permission)
      ) {
        void agentSettingsStore.saveSettings(
          { permissionMode: detail.permission as 'yolo' | 'guarded' | 'edits' | 'ask' | 'custom' },
          { quietSuccess: true },
        );
      }
    };
    window.addEventListener('kory:home-preset', handleHomePreset);

    window.addEventListener('kory:open-project-folder', projects.openProjectFolderPicker);
    window.addEventListener('kory:workspace-new-chat', openWorkspaceNewChat);

    // Voice conductor: panels it can ask for, and steering that uses the
    // composer's model with the same checks a typed send gets.
    const handleOpenPanel = (event: Event) => {
      const panel = (event as CustomEvent<{ panel?: string }>).detail?.panel;
      if (panel === 'notes') {
        if (!notesStore.settings.enabled) return;
        showNotes = true;
      } else if (panel === 'settings' || panel === 'voice_settings') {
        settingsInitialTab = panel === 'voice_settings' ? 'voice' : undefined;
        settingsInitialAgentSection = undefined;
        showSettings = true;
      } else if (panel === 'agents') {
        showAgents = true;
        agentsDismissed = false;
      } else if (panel === 'terminal') {
        // A terminal belongs to a chat; with none open there is nothing to show,
        // so the request stays unhandled and the conductor says so.
        if (!canShowBottomPanel) return;
        showNotes = false;
        if (zenMode) toggleZenMode();
        void tabs.open('terminal');
      } else {
        return;
      }
      event.preventDefault();
    };
    window.addEventListener(OPEN_PANEL_EVENT, handleOpenPanel);
    voiceConductor.setHost({ steerManager: send.conductorSteerManager });

    const handleWorkspaceSnapshot = (event: Event) => {
      const snapshot = (event as CustomEvent).detail as WorkspaceNavigationSnapshot | undefined;
      if (!snapshot) return;
      reconcileWorkspaceSnapshot(snapshot);
    };
    const handleWorkspaceRefresh = () => {
      void refreshWorkspaceNavigation();
    };
    const handleWorkspaceFocus = () => {
      if (document.visibilityState === 'visible') void refreshWorkspaceNavigation();
    };
    const handleProjectUnavailable = (event: Event) => {
      const path = (event as CustomEvent<{ path: string }>).detail.path;
      workspace.clearSessionForUnavailableProject(path);
      toastStore.error(
        'The open project moved or was deleted. Choose a current folder to continue.',
      );
      // Clear the broken path from persistence so it doesn't survive a
      // relaunch or keep triggering API 400s via the requestPath header.
      void workspace.acknowledgeUnavailableProject();
      void refreshWorkspaceNavigation();
    };
    // Push events are authoritative; the interval is only a low-frequency
    // fallback for missed broadcasts (e.g. while the WS reconnects).
    const workspaceRefreshTimer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refreshWorkspaceNavigation();
    }, 30_000);
    window.addEventListener('focus', handleWorkspaceFocus);
    document.addEventListener('visibilitychange', handleWorkspaceFocus);
    window.addEventListener('kory-workspace-snapshot', handleWorkspaceSnapshot);
    window.addEventListener('kory-workspace-refresh', handleWorkspaceRefresh);
    window.addEventListener('kory-project-unavailable', handleProjectUnavailable);

    return () => {
      cleanupTheme?.();
      wsStore.disconnect();
      window.removeEventListener('keydown', handleGlobalKeydown);
      window.removeEventListener('open-note', handleOpenNote);
      window.removeEventListener('open-notes-graph', handleOpenNotesGraph);
      window.removeEventListener('open-project-notes', handleOpenNotesGraph);
      window.removeEventListener('open-knowledge-settings', handleKnowledgeSettings);
      window.removeEventListener('kory-notes-ask-agent', handleNotesAskAgent);
      window.removeEventListener('kory-notes-save-finding', handleNotesSaveFinding);
      window.removeEventListener('open-team-settings', handleOpenTeamSettings);
      window.removeEventListener(
        'open-provider-account-settings',
        handleOpenProviderAccountSettings,
      );
      window.removeEventListener('open-team-settings', handleOpenTeamSettings);
      window.removeEventListener('kory:focus-input', handleFocusInput);
      window.removeEventListener('kory:close-settings', handleCloseSettings);
      window.removeEventListener('kory:home-preset', handleHomePreset);
      window.removeEventListener('kory:open-project-folder', projects.openProjectFolderPicker);
      window.removeEventListener('kory:workspace-new-chat', openWorkspaceNewChat);
      window.removeEventListener(OPEN_PANEL_EVENT, handleOpenPanel);
      voiceConductor.setHost(null);
      window.removeEventListener('kory-workspace-snapshot', handleWorkspaceSnapshot);
      window.removeEventListener('kory-workspace-refresh', handleWorkspaceRefresh);
      window.clearInterval(workspaceRefreshTimer);
      window.removeEventListener('focus', handleWorkspaceFocus);
      window.removeEventListener('visibilitychange', handleWorkspaceFocus);
      window.removeEventListener('kory-project-unavailable', handleProjectUnavailable);
    };
  });

  const workspace = createWorkspaceController(
    {
      requestSnapshot: (path: string, init?: RequestInit) => apiFetch(apiUrl(path), init),
      getActiveSessionWorkingDirectory: () => {
        if (sessionStore.activeSessionId.startsWith('linked-')) return null;
        const active = sessionStore.sessions.find(
          (session) => session.id === sessionStore.activeSessionId,
        );
        return active?.workingDirectory ?? null;
      },
      clearActiveSession: () => {
        if (sessionStore.activeSessionId.startsWith('linked-')) return;
        sessionStore.activeSessionId = '';
      },
    },
    { onProjectChanged: () => void refreshComposerFileMentions() },
  );
  const reconcileWorkspaceSnapshot = workspace.reconcileWorkspaceSnapshot;
  const selectAuthoritativeProject = workspace.selectAuthoritativeProject;
  const deselectAuthoritativeProject = workspace.deselectAuthoritativeProject;
  const refreshWorkspaceNavigation = workspace.refreshWorkspaceNavigation;
  const acknowledgeUnavailableProject = workspace.acknowledgeUnavailableProject;

  function openWorkspaceNewChat() {
    if (isPublicPreview) {
      toastStore.info(PUBLIC_PREVIEW_NOTICE);
      return;
    }
    if (isGuidedDemo || !projectStore.workspaceRoot) return;
    deviceStore.closeCreator();
    deviceStore.closeChat();
    collaborationStore.closeJoinedSession();
    agentRail.selectedAgentId = '';
    gitStore.closeDiff();
    workspace.setLastReconciledSessionId('');
    sessionStore.activeSessionId = '';
    void refreshWorkspaceNavigation();
  }

  // Seed the session→project fence with the stored last-session id. The
  // boot-restored session is not a user switch, so it must not bulldoze the
  // authoritative backend workspace state (deselecting the open project or
  // jumping to the old session's folder on every relaunch).
  workspace.setLastReconciledSessionId(loadLastSessionId());

  $effect(() => {
    const authenticated = appStore.authReady;
    const sessionId = sessionStore.activeSessionId;
    if (
      !authenticated ||
      !sessionId ||
      sessionId.startsWith('linked-') ||
      sessionId === workspace.lastReconciledSessionId
    )
      return;
    workspace.setLastReconciledSessionId(sessionId);
    const session = sessionStore.sessions.find((item) => item.id === sessionId);
    if (session?.workingDirectory) {
      if (!sameProjectPath(session.workingDirectory, projectStore.currentPath)) {
        const selectionGeneration = sessionStore.selectionGeneration;
        void selectAuthoritativeProject(session.workingDirectory).then((selected) => {
          if (selected || sessionStore.selectionGeneration !== selectionGeneration) return;
          workspace.setLastReconciledSessionId('');
          sessionStore.activeSessionId = '';
        });
      }
    } else if (projectStore.workspaceRoot && projectStore.currentPath) {
      void deselectAuthoritativeProject();
    }
  });

  // Enforce the product setting immediately: closing a currently open panel
  // also prevents every dashboard entry point from keeping it reachable.
  $effect(() => {
    if (!notesStore.settings.enabled) showNotes = false;
  });

  async function startDragging(e: MouseEvent) {
    if (
      typeof window === 'undefined' ||
      !('__TAURI__' in window || '__TAURI_INTERNALS__' in window)
    )
      return;

    const interactive = (e.target as HTMLElement | null)?.closest(
      'button, a, input, [role="button"]',
    );
    if (interactive) return;

    const target = (e.target as HTMLElement | null)?.closest('[data-tauri-drag-region]');
    if (target && target.getAttribute('data-tauri-drag-region') !== 'false') {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        await getCurrentWindow().startDragging();
      } catch (err) {
        console.error('Failed to start dragging:', err);
      }
    }
  }

  // Defense in depth for the restricted public build: overlays that expose
  // desktop-only state or destructive actions never stay open.
  $effect(() => {
    if (!isPublicPreview) return;
    if (showSettings) {
      showSettings = false;
      settingsInitialTab = undefined;
      settingsInitialAgentSection = undefined;
    }
    if (showCommandPalette) showCommandPalette = false;
    if (showThemeQuickMenu) showThemeQuickMenu = false;
    if (showTimeTravel) showTimeTravel = false;
  });

  function handleGlobalKeydown(e: KeyboardEvent) {
    if (showOnboarding && !showSettings) return;
    if (e.key === 'Escape' && showThemeQuickMenu) {
      showThemeQuickMenu = false;
      return;
    }

    if (e.key !== 'Escape') {
      lastIdleEscapeAt = 0;
    } else if (
      !e.repeat &&
      !e.defaultPrevented &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !e.shiftKey &&
      !isPublicPreview &&
      !!sessionStore.activeSessionId &&
      !runStateStore.isBusy(sessionStore.activeSessionId) &&
      !showTimeTravel &&
      !showCommandPalette &&
      !showSettings &&
      !showThemeQuickMenu &&
      !document.querySelector('[aria-modal="true"], [role="menu"]')
    ) {
      const gesture = registerEligibleEscape(lastIdleEscapeAt, performance.now());
      lastIdleEscapeAt = gesture.nextAt;
      if (gesture.open) {
        e.preventDefault();
        showTimeTravel = true;
        return;
      }
    } else if (e.key === 'Escape') {
      lastIdleEscapeAt = 0;
    }

    if (shortcutStore.matches('toggle_palette', e)) {
      e.preventDefault();
      if (isPublicPreview) {
        toastStore.info(PUBLIC_PREVIEW_NOTICE);
        return;
      }
      showCommandPalette = !showCommandPalette;
      return;
    }

    if (shortcutStore.matches('toggle_zen_mode', e)) {
      e.preventDefault();
      menuActions.handleMenuAction('toggle_zen_mode');
      return;
    }

    if (shortcutStore.matches('toggle_terminal', e)) {
      e.preventDefault();
      menuActions.handleMenuAction('toggle_terminal');
      return;
    }

    // Reasoning panels own their open state, so the shortcut is broadcast and
    // every visible thinking block flips together.
    if (shortcutStore.matches('toggle_thinking', e)) {
      e.preventDefault();
      window.dispatchEvent(new CustomEvent('kory:toggle-thinking'));
      return;
    }

    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === 'N') {
      e.preventDefault();
      if (notesStore.settings.enabled) showNotes = !showNotes;
      return;
    }

    if (shortcutStore.matches('settings', e)) {
      e.preventDefault();
      if (isPublicPreview) {
        toastStore.info(PUBLIC_PREVIEW_NOTICE);
        return;
      }
      settingsInitialTab = undefined;
      settingsInitialAgentSection = undefined;
      showSettings = true;
    } else if (shortcutStore.matches('new_session', e)) {
      e.preventDefault();
      if (isPublicPreview) {
        toastStore.info(PUBLIC_PREVIEW_NOTICE);
        return;
      }
      deviceStore.openCreator();
    } else if (shortcutStore.matches('focus_input', e)) {
      e.preventDefault();
      inputRef?.focus();
    }
  }

  function loadSuggestionIntoComposer(prompt: string) {
    composerDraft = prompt;
    inputRef?.focus();
  }

  // Public preview: the composer always shows the selected example prompt
  // (read-only). It refills when the preview selects or resets a task.
  $effect(() => {
    if (!isPublicPreview) return;
    const revision = publicPreview.promptRevision;
    if (revision === 0) return;
    composerDraft = publicPreview.prompt;
  });

  let composerFilesRequest = 0;

  function composerWorkspaceKey(): string {
    const sessionId = sessionStore.activeSessionId;
    const session = sessionStore.sessions.find((item) => item.id === sessionId);
    return JSON.stringify([
      sessionId,
      session?.workingDirectory ?? projectStore.requestPath,
      session?.gitWorkspace?.path,
    ]);
  }

  // The execution context this feed is bound to, and whether auth has landed.
  //
  // This effect used to re-run on *any* invalidation of the signals it read and
  // do the work unconditionally. `authStore.isAuthenticated` reads `user`, which
  // `ensureSession()` reassigns on every single request it preflights — so this
  // effect fired once per in-flight API call, each time issuing two more
  // requests (/api/workspace/files and /api/git/status). That is a closed loop:
  // request → preflight → new `user` object → this effect → two more requests.
  // Measured 20 req/s idle, 8 of them `git status`, each spawning 8 git
  // subprocesses (~60 process spawns/second) at ~25% idle CPU.
  //
  // Compare the context and only act when it genuinely changes, with the whole
  // body untracked so incidental reads cannot re-arm it.
  let lastComposerContextKey = '';
  let lastComposerAuthenticated = false;
  $effect(() => {
    const authenticated = authStore.isAuthenticated;
    // Track execution context, not just source project: two chats can use
    // different checkouts of the same project.
    const contextKey = composerWorkspaceKey();
    untrack(() => {
      if (contextKey === lastComposerContextKey && authenticated === lastComposerAuthenticated) {
        return;
      }
      lastComposerContextKey = contextKey;
      lastComposerAuthenticated = authenticated;
      composerFilesRequest++;
      composerProjectFiles = [];
      gitStore.resetForContext();
      if (authenticated || isDemoMode) {
        void refreshComposerFileMentions();
        void gitStore.refreshStatus();
      }
    });
  });

  async function refreshComposerFileMentions(query = ''): Promise<string[]> {
    const key = composerWorkspaceKey();
    const request = ++composerFilesRequest;
    const isCurrent = () => request === composerFilesRequest && key === composerWorkspaceKey();
    const session = sessionStore.sessions.find((item) => item.id === sessionStore.activeSessionId);
    const fromContent = session?.gitWorkspace ? [] : extractProjectFiles(currentProjectContent);
    try {
      const qs = query.trim() ? `?q=${encodeURIComponent(query.trim())}` : '';
      const res = await apiFetch(apiUrl(`/api/workspace/files${qs}`));
      if (res.ok) {
        const data = await res.json();
        if (!isCurrent()) return [];
        if (data.ok && Array.isArray(data.data)) {
          composerProjectFiles = [...new Set([...fromContent, ...data.data])].sort((a, b) =>
            a.localeCompare(b),
          );
          return composerProjectFiles;
        }
      }
    } catch (err: unknown) {
      console.warn(
        'Failed to fetch workspace file mentions:',
        err instanceof Error ? err.message : String(err),
      );
      // Workspace listing unavailable — use imported project content only
    }
    if (!isCurrent()) return [];
    composerProjectFiles = fromContent;
    return composerProjectFiles;
  }

  function extractProjectFiles(content: string): string[] {
    if (!content.trim()) return [];
    const unique = new Set<string>();

    const fileHeaderPattern = /^---\s+(.+?)\s+---$/gm;
    let match: RegExpExecArray | null;
    while ((match = fileHeaderPattern.exec(content)) !== null) {
      const candidate = match[1].trim();
      if (
        candidate &&
        !candidate.toLowerCase().startsWith('project structure') &&
        !candidate.toLowerCase().startsWith('file list')
      ) {
        unique.add(candidate);
      }
    }

    const fileListSection = content.match(/--- File List ---\n([\s\S]*)$/);
    if (fileListSection?.[1]) {
      for (const line of fileListSection[1].split('\n')) {
        const candidate = line.trim();
        if (candidate && !candidate.startsWith('...') && !candidate.startsWith('---')) {
          unique.add(candidate);
        }
      }
    }

    return Array.from(unique).slice(0, 500);
  }

  // Project/workspace lifecycle (folder opens, recent list, name dialogs,
  // workspace quick actions) lives in the project-actions composable.
  const projects = createProjectActions({
    selectAuthoritativeProject,
    reconcileWorkspaceSnapshot,
    setLastReconciledSessionId: (sessionId) => workspace.setLastReconciledSessionId(sessionId),
    refreshComposerFileMentions: () => void refreshComposerFileMentions(),
    setCurrentProjectContent: (text) => {
      currentProjectContent = text;
    },
    focusInput: () => inputRef?.focus(),
    clickProjectFolderInput: () => projectFolderInput?.click(),
    openSettings: (tab) => {
      settingsInitialTab = tab;
      settingsInitialAgentSection = undefined;
      showSettings = true;
    },
  });

  function toggleZenMode() {
    if (!zenMode) {
      showSidebarBeforeZen = showSidebar;
      showAgentsBeforeZen = showAgents;
      showSidebar = false;
      showAgents = false;
      zenMode = true;
    } else {
      zenMode = false;
      showSidebar = showSidebarBeforeZen;
      showAgents = showAgentsBeforeZen;
    }
  }

  function toggleAgentRail() {
    if (showAgents && !agentsDismissed) {
      showAgents = false;
      agentsDismissed = true;
    } else {
      showAgents = true;
      agentsDismissed = false;
    }
  }

  // Menu-bar/palette actions and the composer's local slash commands route
  // through the menu-actions composable; page chrome toggles arrive as deps.
  const menuActions = createMenuActions({
    projects,
    openSettings: (tab, agentSection) => {
      settingsInitialTab = tab;
      settingsInitialAgentSection = agentSection;
      showSettings = true;
    },
    toggleZenMode,
    toggleSidebar: () => {
      showSidebar = !showSidebar;
    },
    toggleNotes: () => {
      if (notesStore.settings.enabled) showNotes = !showNotes;
    },
    toggleTerminal: () => {
      if (!hasWorkspace) {
        toastStore.info('Open a chat to use its terminal');
        return;
      }
      if (workspaceVisible && tabs.selected?.kind === 'terminal') tabs.main();
      else {
        if (zenMode) toggleZenMode();
        showNotes = false;
        void tabs.open('terminal');
      }
    },
    openPullRequestPanel: () => {
      if (!hasWorkspace) return;
      if (workspaceVisible && tabs.selected?.kind === 'changes' && tabs.selected.changesSection === 'pull-request') {
        tabs.main();
        return;
      }
      if (zenMode) toggleZenMode();
      showNotes = false;
      tabs.openChanges('pull-request');
    },
    openThemeQuickMenu: () => {
      showThemeQuickMenu = true;
    },
    toggleCommandPalette: () => {
      showCommandPalette = !showCommandPalette;
    },
    toggleAgentRail,
    setShowTimeTravel: (open) => {
      showTimeTravel = open;
    },
    openWorkflows: (task) => {
      workflowTask = task;
      workflowSessionId = sessionStore.activeSessionId;
      workflowHostSessionId = sessionStore.activeSessionId;
      showWorkflows = true;
    },
    composerDraft: () => composerDraft,
    focusInput: () => inputRef?.focus(),
    clickProjectFileInput: () => projectFileInput?.click(),
    insertPromptTemplate: (name) => insertPromptTemplate(name, inputRef),
    nativeCommands: () => composerWiring.nativeCommands,
    activeComposerModel: () => activeComposerModel,
  });

  function loadLayoutPrefs() {
    try {
      const raw = previewPreferenceStorage()?.getItem(LAYOUT_PREFS_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== 'object' || parsed === null) return;

      const maybe = parsed as Record<string, unknown>;
      if (typeof maybe.showSidebar === 'boolean') showSidebar = maybe.showSidebar;
      if (typeof maybe.showAgents === 'boolean') showAgents = maybe.showAgents;
      if (typeof maybe.agentsDismissed === 'boolean') agentsDismissed = maybe.agentsDismissed;
    } catch (err: unknown) {
      console.debug(
        'Failed to parse layout prefs from localStorage:',
        err instanceof Error ? err.message : String(err),
      );
      // Ignore malformed local prefs and fall back to defaults.
    }
  }

  $effect(() => {
    const storage = previewPreferenceStorage();
    if (!storage) return;
    storage.setItem(
      LAYOUT_PREFS_KEY,
      JSON.stringify({
        showSidebar,
        showAgents,
        agentsDismissed,
      }),
    );
  });

  // Send/steer/stop, the no-project gate, model configuration warnings and
  // remote host consent live in the send orchestrator.
  const inlineAgent = $derived(agentInPanel ? undefined : agentRail.selectedAgent);
  const inlineAgentId = $derived(inlineAgent ? agentRail.selectedAgentId : undefined);
  const send = createSendOrchestrator({
    selectedAgentId: () => inlineAgentId ?? '',
    openSettings: (tab) => {
      settingsInitialTab = tab;
      settingsInitialAgentSection = undefined;
      showSettings = true;
    },
    activeComposerModel: () => activeComposerModel,
    activeComposerReasoning: () => activeComposerReasoning,
  });

  let composerBox = $state<ReturnType<typeof CommandInput>>();

  const composerSession = $derived(
    sessionStore.sessions.find((session) => session.id === sessionStore.activeSessionId),
  );
  const composerSteering = $derived(
    agentStore.getSteeringSnapshot(
      sessionStore.activeSessionId ?? '',
      inlineAgentId || 'kory-manager',
    ),
  );

  let composerStopping = $derived(
    !!sessionStore.activeSessionId &&
      wsStore.isCancellationPending(
        sessionStore.activeSessionId,
        inlineAgentId,
      ),
  );

  let activeAgents = $derived(
    runningWorkers(agentStore.getSessionAgents(sessionStore.activeSessionId)),
  );
  /** Mirrors the branches of the `feed` snippet that fall through to ManagerFeed. */
  let managerFeedShown = $derived(
    !collaborationStore.activeJoinedSession &&
      !(
        !sessionStore.activeSessionId &&
        (projectStore.workspaceRoot || !projectStore.currentPath)
      ) &&
      !gitStore.state.activeDiff &&
      (!agentRail.selectedAgent || agentInPanel),
  );
  let composerFileMentions = $derived(
    composerProjectFiles.length > 0
      ? composerProjectFiles
      : sessionStore.sessions.find((item) => item.id === sessionStore.activeSessionId)?.gitWorkspace
        ? []
        : extractProjectFiles(currentProjectContent),
  );
  let connectedProviders = $derived(
    wsStore.providers.filter((provider) => provider.connectionState === 'verified').length,
  );
  let connectionDot = $derived(
    isDemoMode
      ? 'bg-[var(--color-success)]'
      : wsStore.status === 'connected'
        ? 'bg-[var(--color-success)]'
        : wsStore.status === 'connecting'
          ? 'bg-[var(--color-warning)] animate-pulse'
          : 'bg-[var(--color-error)]',
  );
  let connectionStatusLabel = $derived(
    isPublicPreview
      ? 'Example workspace'
      : isDemoMode
        ? 'Realtime online'
        : wsStore.status === 'connected'
          ? 'Realtime connected'
          : wsStore.status === 'connecting'
            ? 'Realtime connecting'
            : wsStore.status === 'error'
              ? 'Realtime connection error'
              : 'Realtime offline',
  );
</script>

<svelte:head>
  <title
    >{collaborationStore.activeJoinedSession
      ? `${collaborationStore.activeJoinedSession.sessionName} — Koryphaios`
      : projectStore.currentPath
        ? `${projectStore.displayName} — Koryphaios`
        : 'Koryphaios — Workspace'}</title
  >
</svelte:head>

<!-- The chat's pending question or next step. Under the transcript they are
       drawn over the chat background; other views show them above the bar.
       A question is never gated on the context bar's own visibility rules. -->
{#snippet chatCards()}
  <QuestionCard />
  {#if !startWindowOnly && !collaborationStore.activeJoinedSession && !isDemoMode && sessionStore.activeSessionId && !agentRail.selectedAgent}
    <NextStepCard
      sessionId={sessionStore.activeSessionId}
      feed={wsStore.feed}
      busy={runStateStore.isBusy(sessionStore.activeSessionId) ||
        !!wsStore.pendingQuestion ||
        wsStore.isLoadingSession}
      onChoose={(reply) => composerBox?.sendReply(reply) ?? false}
      onAutoReply={(reply) => nextStepAutoReply(sessionStore.activeSessionId, reply)}
    />
  {/if}
{/snippet}

<AppShell
  {showSidebar}
  {zenMode}
  modalOpen={showSettings || showOnboarding}
  panelOpen={workspaceVisible && (hasWorkspace ? tabs.openPane : tabs.selected?.kind === 'plan')}
  panelExpanded={tabs.expanded}
  panelAgent={agentInPanel}
  panelWide={workspaceVisible && tabs.selected?.kind === 'chat'}
  panelLabel={agentRail.selectedAgent?.identity.name || tabs.selected?.title}
  bind:panelCompact
  showNotes={notesScreenVisible}
  activeSessionId={sessionStore.activeSessionId}
  {connectionDot}
  {connectionStatusLabel}
  {connectedProviders}
  recentProjects={projects.recent}
  onSidebarAction={menuActions.handleMenuAction}
  onHideSidebar={() => (showSidebar = false)}
  onShowSidebar={() => (showSidebar = true)}
  {startDragging}
>
  {#snippet menubar()}
    <MenuBar
      {showSidebar}
      {showAgents}
      {showNotes}
      notesEnabled={notesStore.settings.enabled}
      {zenMode}
      projectName={deviceStore.activeChat
        ? deviceStore.activeChat.workspaceName
        : (collaborationStore.activeJoinedSession?.sessionName ?? projectStore.displayName)}
      linkedDeviceName={linkedMachine?.identity.name ?? deviceStore.activeChat?.deviceName}
      {activeAgents}
      recentProjects={projects.recent}
      onAction={menuActions.handleMenuAction}
    />
  {/snippet}

  {#snippet fileInputs()}
    {#if !isPublicPreview}
      <input
        bind:this={projectFileInput}
        type="file"
        class="hidden"
        accept=".txt,.md,.json,.yaml,.yml,.toml,.csv"
        onchange={projects.handleProjectFileSelected}
      />
      <input
        bind:this={projectFolderInput}
        type="file"
        class="hidden"
        webkitdirectory
        multiple
        onchange={projects.handleProjectFolderSelected}
      />
    {/if}
  {/snippet}

  {#snippet agentRailSlot()}
    {#if !collaborationStore.activeJoinedSession}
      <AgentRail
        rail={agentRail}
        visible={showAgents}
        forceHidden={agentsDismissed}
        workspace={hasWorkspace || sampleWorkspace ? tabs : undefined}
        title={activeChatSession?.title || 'Main chat'}
        notesEnabled={notesStore.settings.enabled}
        compact={panelCompact}
        bind:menuOpen={addMenuOpen}
      >
        {#snippet actions()}
          {#if hasWorkspace && activeChatSession}
            <ChatHeader session={activeChatSession} inline />
          {/if}
        {/snippet}
      </AgentRail>
    {/if}
  {/snippet}

  {#snippet workspacePanel()}
    {#if agentInPanel && agentRail.selectedAgent}
      <ScopedErrorBoundary label="Agent thread">
        <AgentThreadFeed
          agent={agentRail.selectedAgent}
          feed={agentRail.selectedAgentFeed}
          isStreaming={agentRail.selectedAgentIsRunning}
          onClose={() => void agentRail.closeAgent(agentRail.selectedAgentId)}
        />
        {#if sessionStore.activeSessionId}
          {@const sessionId = sessionStore.activeSessionId}
          {@const agentId = agentRail.selectedAgentId}
          {@const steering = agentStore.getSteeringSnapshot(sessionId, agentId)}
          {#key JSON.stringify([sessionId, agentId])}
            <div class="composer-shell shrink-0">
              <CommandInput
                {sessionId}
                draftKey={`worker:${sessionId}:${agentId}`}
                targetAgentId={agentId}
                forcedModel={`${agentRail.selectedAgent.identity.provider}:${agentRail.selectedAgent.identity.model}`}
                placeholder={agentRail.inputPlaceholder}
                isRunning={agentRail.selectedAgentIsRunning}
                isStopping={wsStore.isCancellationPending(sessionId, agentId)}
                activeRunId={steering.activeRunId}
                queuePaused={steering.paused}
                busySendAction={composerSession?.busySendAction}
                fileMentions={composerFileMentions}
                onRefreshFileMentions={refreshComposerFileMentions}
                onSend={send.send}
                onStop={() => void wsStore.cancelAgent(sessionId, agentId).catch(() => undefined)}
              />
            </div>
          {/key}
        {/if}
      </ScopedErrorBoundary>
    {/if}
    {#if sampleWorkspace && tabs.selected?.kind === 'plan'}
      {#await import('$lib/components/shell/WorkspacePlan.svelte')}
        <p class="m-auto text-xs" role="status">Opening example plan…</p>
      {:then module}
        <module.default sessionId={sessionStore.activeSessionId} text={planEntry?.text ?? ''} busy={runStateStore.isBusy(sessionStore.activeSessionId)} ready={false} approve={async () => {}} />
      {:catch error}
        <p class="m-auto text-xs" role="alert">{error instanceof Error ? error.message : 'Could not load example plan'}</p>
      {/await}
    {:else if hasWorkspace && tabs.tabs.length}
      {#await import('$lib/components/shell/WorkspaceViews.svelte')}
        {#if tabs.selected}<p class="m-auto text-xs" role="status">Opening {tabs.selected.title}…</p>{/if}
      {:then module}
        <module.default
          {tabs}
          sessionId={sessionStore.activeSessionId}
          revision={activeChatSession?.version}
          busy={runStateStore.isBusy(sessionStore.activeSessionId)}
          model={activeComposerModel}
          onsend={send.sendSideChat}
          onComposerSend={send.send}
          onExecuteCommand={menuActions.handleSlashCommand}
          onOpenSettings={(section, agentSection) => {
            settingsInitialTab = section === 'advanced' ? 'experimental' : (section ?? 'providers');
            settingsInitialAgentSection = agentSection;
            showSettings = true;
          }}
          onOpenWorkflows={(draft, owner) => {
            workflowSessionId = owner ?? sessionStore.activeSessionId;
            workflowHostSessionId = sessionStore.activeSessionId;
            workflowTask = draft;
            showWorkflows = true;
          }}
          onAdvancedGit={hasWorkspace ? openAdvancedGit : undefined}
          slashCommands={composerWiring.slashCommandList}
          fileMentions={composerFileMentions}
          onRefreshFileMentions={refreshComposerFileMentions}
          showNotes={notesScreenVisible}
          visible={workspaceVisible}
          plan={planEntry?.text ?? ''}
          ready={planReady && planEntry?.text.trim() === currentPlanText && interactionMode === 'plan'}
          approve={approvePlan}
          hasProjectFolder={activeSessionHasIsolatedCheckout}
          obscured={!workspaceVisible || addMenuOpen || showSettings || showOnboarding || showCommandPalette || showThemeQuickMenu}
        />
      {:catch error}
        <p class="m-auto text-xs" role="alert">{error instanceof Error ? error.message : 'Could not load workspace'}</p>
      {/await}
    {/if}
  {/snippet}

  {#snippet feed()}
    {#if deviceStore.activeChat}
      <div
        class="flex shrink-0 items-center gap-2 border-b border-[var(--color-border)] px-4 py-2 text-xs text-[var(--color-text-secondary)]"
      >
        {#if linkedMachine}<SidebarIdentityIcon target={linkedMachine} size={16} />{:else}<Monitor size={15} />{/if}
        <strong class="truncate text-[var(--color-text-primary)]"
          >{linkedMachine?.identity.name ?? deviceStore.activeChat.deviceName}</strong>
        <span class="truncate">· {deviceStore.activeChat.workspaceName}</span>
        {#if deviceStore.error}<span role="alert" class="text-[var(--color-error)]"
            >{deviceStore.error}</span
          >{/if}
      </div>
    {/if}
    {#if collaborationStore.activeJoinedSession}
      <TeamWorkspace />
    {:else if projectStore.workspaceRoot && !sessionStore.activeSessionId}
      <WorkspaceNewChat
        onSelectFolder={(path) =>
          menuActions
            .handleMenuAction(`select_project:${encodeURIComponent(path)}`)
            .catch((error) => toastStore.error(String(error)))}
        onBrowseFolder={() => void menuActions.handleMenuAction('open_project_folder')}
        onOpenWorkspace={() => void menuActions.handleMenuAction('open_workspace')}
        onNewProject={() => void menuActions.handleMenuAction('new_project')}
      />
    {:else if !projectStore.currentPath && !sessionStore.activeSessionId}
      <!--
        Welcome screen: centered within the FEED AREA, not the viewport.
        The previous `position: fixed; top: 50%` anchored to the viewport, so
        the card visually overlapped the menubar (top, 52px) and the composer
        (bottom, ~150px) as the window shrunk. Centering inside the feed
        container (flex items-center justify-center) makes the card respect
        the available area; overflow-y-auto lets it scroll when too tall, and
        min-h-0 ensures the flex item can actually shrink below its content
        height on very short windows.
      -->
      <div
        class="flex min-h-0 flex-1 items-center justify-center overflow-y-auto p-3 sm:p-4"
        style="background: var(--color-surface-1);"
      >
        <div
          class="w-full max-w-xl rounded-lg border px-4 py-5 text-center sm:px-5 sm:py-6"
          style="background: var(--color-surface-2); border-color: var(--color-border);"
        >
          <div class="mb-4">
            <img
              src={`${appBase}/logo-64.png`}
              alt="Koryphaios"
              class="mx-auto rounded-lg opacity-90"
              style="width: 48px; height: 48px;"
            />
          </div>

          <h2 class="mb-2 text-xl font-semibold" style="color: var(--color-text-primary);">
            Open a project to start working
          </h2>
          <p
            class="mx-auto mb-5 max-w-md text-sm leading-relaxed"
            style="color: var(--color-text-secondary);"
          >
            Open a project or choose a recent one to start a session.
          </p>

          {#if projectStore.unavailablePath}
            <div
              class="mb-4 rounded-lg border px-3 py-2.5 text-left"
              style="border-color: var(--color-warning); background: color-mix(in srgb, var(--color-warning) 10%, transparent);"
              role="status"
            >
              <div class="flex items-start gap-3">
                <AlertTriangle
                  size={18}
                  class="mt-0.5 shrink-0"
                  style="color: var(--color-warning);"
                />
                <div class="min-w-0 flex-1">
                  <div class="text-sm font-semibold" style="color: var(--color-text-primary);">
                    Folder moved or deleted
                  </div>
                  <div class="mt-1 truncate text-xs" style="color: var(--color-text-secondary);">
                    {projectStore.unavailablePath}
                  </div>
                  <p class="mt-2 text-xs leading-relaxed" style="color: var(--color-text-muted);">
                    Koryphaios stopped using the stale path. Open its new location or choose one of
                    the current workspace folders below.
                  </p>
                  <button
                    type="button"
                    class="mt-3 rounded-lg border px-3 py-1.5 text-xs font-medium transition-colors hover:bg-[var(--color-surface-2)]"
                    style="border-color: var(--color-border); color: var(--color-text-secondary);"
                    onclick={() => void acknowledgeUnavailableProject()}
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            </div>
          {/if}

          <div class="mb-5 flex flex-col gap-1">
            <button
              type="button"
              class="flex items-center justify-center gap-3 rounded-md px-2 py-2 text-sm font-semibold transition-colors hover:bg-[var(--color-surface-3)]"
              style="color: var(--color-text-primary);"
              onclick={() => menuActions.handleMenuAction('new_project')}
            >
              <FolderPlus size={18} />
              <span>New Project</span>
            </button>

            <button
              type="button"
              class="flex items-center justify-center gap-3 rounded-md px-2 py-2 text-sm font-semibold transition-colors hover:bg-[var(--color-surface-3)]"
              style="color: var(--color-text-primary);"
              onclick={() => menuActions.handleMenuAction('open_project_folder')}
            >
              <FolderOpen size={18} />
              <span>Open Project</span>
            </button>

            <button
              type="button"
              class="flex items-center justify-center gap-3 rounded-md px-2 py-2 text-sm font-semibold transition-colors hover:bg-[var(--color-surface-3)]"
              style="color: var(--color-text-primary);"
              onclick={() => menuActions.handleMenuAction('open_workspace')}
            >
              <FolderPlus size={18} />
              <span>Open Workspace</span>
            </button>
          </div>

          {#if projectStore.workspaceRoot || projectStore.openProjects.length > 0}
            <div class="mb-5 text-left">
              <div
                class="mb-2 px-1 text-xs font-semibold uppercase tracking-[0.14em]"
                style="color: var(--color-text-muted);"
              >
                Projects
              </div>
              <div class="flex flex-wrap gap-2">
                {#if projectStore.workspaceRoot}
                  <button
                    type="button"
                    class="rounded-md border px-3 py-1.5 text-xs font-medium transition-colors hover:bg-[var(--color-surface-3)]"
                    style="border-color: {sameProjectPath(
                      projectStore.currentPath,
                      projectStore.workspaceRoot,
                    )
                      ? 'var(--color-accent)'
                      : 'var(--color-border)'}; color: var(--color-text-primary);"
                    onclick={() =>
                      menuActions.handleMenuAction(
                        `select_project:${encodeURIComponent(projectStore.workspaceRoot ?? '')}`,
                      )}
                    title={projectStore.workspaceRoot}
                  >
                    {workspaceTarget(projectStore.workspaceRoot).identity.name} · workspace root
                  </button>
                {/if}
                {#each projectStore.openProjects as path (path)}
                  <button
                    type="button"
                    class="rounded-md border px-3 py-1.5 text-xs font-medium transition-colors hover:bg-[var(--color-surface-3)]"
                    style="border-color: {sameProjectPath(projectStore.currentPath, path)
                      ? 'var(--color-accent)'
                      : 'var(--color-border)'}; color: var(--color-text-primary);"
                    onclick={() =>
                      menuActions.handleMenuAction(`select_project:${encodeURIComponent(path)}`)}
                    title={path}
                  >
                    {projectDisplayName(path)}
                  </button>
                {/each}
              </div>
            </div>
          {/if}

          {#if projects.recent.length > 0}
            <div class="text-left">
              <div class="mb-2 flex items-center gap-2 px-1">
                <Clock size={14} style="color: var(--color-text-muted);" />
                <span
                  class="text-xs font-semibold uppercase tracking-[0.14em]"
                  style="color: var(--color-text-muted);">Recent projects</span
                >
              </div>
              <div class="flex flex-col gap-1">
                {#each projects.recent.slice(0, 5) as project (project.id)}
                  <div
                    role="button"
                    tabindex="0"
                    class="flex cursor-pointer items-center justify-between gap-2 rounded-md border px-3 py-2 text-left text-sm transition-colors hover:bg-[var(--color-surface-3)]"
                    style="color: var(--color-text-primary); border-color: var(--color-border); background: var(--color-surface-1);"
                    onclick={() => menuActions.handleMenuAction(`open_recent:${project.id}`)}
                    onkeydown={(e) => {
                      if (e.key === 'Enter')
                        menuActions.handleMenuAction(`open_recent:${project.id}`);
                    }}
                    title={project.path || project.fileName || project.title}
                  >
                    <button
                      type="button"
                      class="shrink-0 rounded-md p-1 transition-colors hover:bg-[var(--color-surface-3)]"
                      style="color: var(--color-text-muted);"
                      onclick={(e) => {
                        e.stopPropagation();
                        projects.removeRecentProjectEntry(project.id);
                      }}
                      title="Remove from recent projects"
                      aria-label={`Remove ${project.title} from recent projects`}
                    >
                      <X size={13} />
                    </button>
                    <span class="truncate font-medium flex-1">{project.title}</span>
                    <span
                      class="shrink-0 text-xs truncate max-w-[150px]"
                      style="color: var(--color-text-muted);"
                    >
                      {project.path
                        ? project.path.split('/').pop() || project.path.split('\\').pop()
                        : project.fileName || ''}
                    </span>
                  </div>
                {/each}
              </div>
            </div>
          {/if}
        </div>
      </div>
    {:else if gitStore.state.activeDiff}
      <DiffEditor {zenMode} />
    {:else if agentRail.selectedAgent && !agentInPanel}
      <AgentThreadFeed
        agent={agentRail.selectedAgent}
        feed={agentRail.selectedAgentFeed}
        isStreaming={agentRail.selectedAgentIsRunning}
        onClose={() => void agentRail.closeAgent(agentRail.selectedAgentId)}
      />
    {:else}
      {#if !startWindowOnly && !deviceStore.activeChat && activeChatSession}
        {#if hasWorkspace && workspaceVisible}
          {#if activeChatSession.forkedFromSessionId}<ForkLineageBar session={activeChatSession} />{/if}
          <PendingResumeBanner sessionId={activeChatSession.id} />
        {:else}
          <ChatHeader session={activeChatSession} />
        {/if}
      {/if}
      <ScopedErrorBoundary label="Chat history">
        <ManagerFeed
          onUseSuggestion={loadSuggestionIntoComposer}
          centered={startWindowOnly}
          footer={chatCards}
        />
      </ScopedErrorBoundary>
    {/if}
  {/snippet}

  {#snippet contextBar()}
    <ComputerUseLive />
    {#if !managerFeedShown}
      {@render chatCards()}
    {/if}
    {#if !startWindowOnly}
      <!-- Context occupancy is informational (not cost tracking) — ALWAYS visible
         for an open session: known window → segmented bar; unknown window →
         tokens-used with an explicit "window unknown" label; no data yet →
         muted awaiting state. Never silently absent. -->
      {#if !collaborationStore.activeJoinedSession && (deviceStore.activeChat || projectStore.currentPath) && sessionStore.activeSessionId}
        <ContextCacheBar
          onCompact={!isPublicPreview && !isDemoMode && !deviceStore.activeChat
            ? () => menuActions.handleMenuAction('session_compact')
            : undefined}
          compactDisabled={!activeComposerModel || runStateStore.isBusy(sessionStore.activeSessionId)}
        />
      {/if}
    {/if}
  {/snippet}

  {#snippet composer()}
    {#if !startWindowOnly && !collaborationStore.activeJoinedSession && (deviceStore.activeChat || !(projectStore.workspaceRoot && !sessionStore.activeSessionId))}
      <PanelErrorBoundary label="Workflow panel">
        <WorkflowPanel
          open={showWorkflows}
          sessionId={workflowSessionId || sessionStore.activeSessionId}
          initialTask={workflowTask}
          onclose={() => (showWorkflows = false)}
          onchange={() => void refreshActiveWorkflow()}
        />
      </PanelErrorBoundary>
      {#if !isDemoMode && !isPublicPreview && sessionStore.activeSessionId}
        {#key sessionStore.activeSessionId}
          <ProjectMailbox sessionId={sessionStore.activeSessionId} />
        {/key}
      {/if}
      {#if !isDemoMode && sessionStore.activeSessionId && !inlineAgent}
        {#key sessionStore.activeSessionId}
          <SteeringStatus
            sessionId={sessionStore.activeSessionId}
            running={runStateStore.isBusy(sessionStore.activeSessionId)}
          />
        {/key}
      {/if}
      <CommandInput
        bind:this={composerBox}
        bind:inputRef
        bind:value={composerDraft}
        draftKey={sessionStore.activeSessionId || 'welcome'}
        onSend={send.send}
        targetAgentId={inlineAgentId}
        activeRunId={inlineAgentId
          ? composerSteering.activeRunId
          : (runStateStore.getRunId(sessionStore.activeSessionId) ?? composerSteering.activeRunId)}
        busySendAction={composerSession?.busySendAction}
        queuePaused={composerSteering.paused}
        onExecuteCommand={menuActions.handleSlashCommand}
        isRunning={isPublicPreview
          ? publicPreview.status === 'running' || publicPreview.status === 'waiting'
          : inlineAgent
            ? agentRail.selectedAgentIsRunning
            : runStateStore.isRunning(sessionStore.activeSessionId)}
        isStopping={isPublicPreview ? false : composerStopping}
        isWaiting={isPublicPreview
          ? false
          : !inlineAgent &&
            runStateStore.isWaiting(sessionStore.activeSessionId)}
        waitingReason={isPublicPreview ? '' : runStateStore.getWaitingReason(sessionStore.activeSessionId)}
        onStop={() => {
          if (isPublicPreview) {
            void import('$lib/public-preview.svelte').then((m) => m.previewStop());
            return;
          }
          send.stop();
        }}
        onOpenSettings={(section, agentSection) => {
          settingsInitialTab = section === 'advanced' ? 'experimental' : (section ?? 'providers');
          settingsInitialAgentSection = agentSection;
          showSettings = true;
        }}
        onOpenWorkflows={() => {
          workflowSessionId = sessionStore.activeSessionId;
          workflowHostSessionId = sessionStore.activeSessionId;
          workflowTask = composerDraft;
          showWorkflows = true;
        }}
        workflowStatus={activeWorkflow}
        slashCommands={composerWiring.slashCommandList}
        fileMentions={composerFileMentions}
        onRefreshFileMentions={refreshComposerFileMentions}
        placeholder={agentInPanel ? 'Message manager…' : agentRail.inputPlaceholder}
        initialModel={isPublicPreview
          ? PUBLIC_PREVIEW_MODEL
          : isDemoMode
            ? 'deepseek:deepseek-v4.1-flash'
            : ''}
        initialReasoningLevel={isPublicPreview ? PUBLIC_PREVIEW_REASONING : ''}
        disableModelPreviewRequests={isDemoMode || !!deviceStore.activeChat}
        bind:selectedModel={activeComposerModel}
        bind:selectedReasoningLevel={activeComposerReasoning}
        forcedModel={inlineAgent
          ? `${inlineAgent.identity.provider}:${inlineAgent.identity.model}`
          : ''}
        {interactionMode}
        {planReady}
        planInSidebar={workspaceVisible && tabs.selected?.kind === 'plan'}
        onAdvancedGit={hasWorkspace ? openAdvancedGit : undefined}
        onInteractionModeChange={async (mode) => {
          if (isGuidedDemo) {
            toastStore.info('Not available in this demo');
            return;
          }
          if (!sessionStore.activeSessionId) return;
          if (await sessionStore.setInteractionMode(sessionStore.activeSessionId, mode)) {
            toastStore.info(
              mode === 'plan'
                ? 'Plan mode active. It does not block edits: your permission preset still decides what is allowed'
                : 'Act mode active',
            );
          }
        }}
        onApprovePlan={approvePlan}
      />
    {/if}
  {/snippet}

  {#snippet bottomPanel()}
    {#if canShowBottomPanel && bottomPanelStore.open && !showNotes}
      <PanelErrorBoundary label="Terminal">
        <BottomPanel
          sessionId={sessionStore.activeSessionId}
          hasProjectFolder={!!activeSessionHasIsolatedCheckout}
        />
      </PanelErrorBoundary>
    {/if}
  {/snippet}

  {#snippet backgroundShells()}
    {#if !isDemoMode && !collaborationStore.activeJoinedSession && sessionStore.activeSessionId}
      <BackgroundShells sessionId={sessionStore.activeSessionId} />
    {/if}
  {/snippet}
</AppShell>

<PermissionDialog />
<PanelErrorBoundary label="Rewind">
  <TimeTravelPanel bind:open={showTimeTravel} />
</PanelErrorBoundary>
<RewindDialog />
{#if saveFinding}
  <SaveFindingDialog finding={saveFinding} onClose={() => (saveFinding = null)} />
{/if}

{#if !showGitConflicts && gitStore.state.conflicts.length > 0}
  <button
    type="button"
    class="fixed bottom-5 right-5 z-[80] flex items-center gap-2 rounded-xl border px-3 py-2 text-xs font-semibold shadow-lg transition-colors hover:bg-[var(--color-surface-3)]"
    style="background: var(--color-error-bg); border-color: color-mix(in srgb, var(--color-error) 35%, var(--color-border)); color: var(--color-error);"
    aria-label={`Review ${gitStore.state.conflicts.length} unresolved Git conflict${gitStore.state.conflicts.length === 1 ? '' : 's'}`}
    onclick={() => (showGitConflicts = true)}
  >
    <AlertTriangle size={15} aria-hidden="true" />
    <span>Unresolved Git conflicts</span>
    <span
      class="min-w-5 rounded-full px-1.5 py-0.5 text-center text-[11px]"
      style="background: color-mix(in srgb, var(--color-error) 16%, transparent);"
    >
      {gitStore.state.conflicts.length}
    </span>
  </button>
{/if}
{#if showGitConflicts && gitStore.state.conflicts.length > 0}
  <GitConflictDialog
    conflicts={gitStore.state.conflicts}
    onClose={() => (showGitConflicts = false)}
  />
{/if}
<ThemePickerModal open={showThemeQuickMenu} onClose={() => (showThemeQuickMenu = false)} />

{#if send.noProjectPrompt}
  <div
    class="fixed inset-0 z-[90] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
  >
    <div
      class="w-full max-w-md rounded-2xl border p-6 shadow-2xl"
      style="background: var(--color-surface-2); border-color: var(--color-border);"
      role="alertdialog"
      aria-label="No project open"
    >
      <h3 class="text-base font-semibold mb-2" style="color: var(--color-text-primary);">
        No project open
      </h3>
      <p class="text-sm mb-5 leading-relaxed" style="color: var(--color-text-secondary);">
        The agent works inside a current project folder. Choose one so file access, sessions, and
        workspace refresh all stay scoped to the same location.
      </p>
      <div class="flex flex-col gap-2">
        <button
          type="button"
          class="w-full rounded-xl px-4 py-2.5 text-sm font-semibold transition-colors"
          style="background: var(--color-accent); color: var(--color-on-accent);"
          onclick={() => {
            send.noProjectPrompt = false;
            menuActions.handleMenuAction('open_project_folder');
          }}
        >
          Choose Project Folder…
        </button>
        <button
          type="button"
          class="w-full rounded-xl px-4 py-2 text-xs font-medium transition-colors hover:bg-[var(--color-surface-3)]"
          style="color: var(--color-text-muted);"
          onclick={() => {
            send.noProjectPrompt = false;
          }}
        >
          Cancel
        </button>
      </div>
    </div>
  </div>
{/if}

{#if projects.newProjectPrompt}
  <div
    class="fixed inset-0 z-[90] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
  >
    <div
      class="w-full max-w-md rounded-2xl border p-6 shadow-2xl"
      style="background: var(--color-surface-2); border-color: var(--color-border);"
      role="dialog"
      aria-label="Name your project"
    >
      <h3 class="text-base font-semibold mb-2" style="color: var(--color-text-primary);">
        Name your project
      </h3>
      <p class="text-sm mb-4 leading-relaxed" style="color: var(--color-text-secondary);">
        A folder with this name will be created in {projects.newProjectPrompt.parentPath}.
      </p>
      <!-- svelte-ignore a11y_autofocus -->
      <input
        type="text"
        class="input w-full text-sm mb-4"
        bind:value={projects.newProjectNameInput}
        autofocus
        onkeydown={(e) => {
          if (e.key === 'Enter') void projects.confirmNewProjectName();
          if (e.key === 'Escape') projects.newProjectPrompt = null;
        }}
      />
      <div class="flex justify-end gap-2">
        <button
          type="button"
          class="rounded-xl px-4 py-2 text-xs font-medium transition-colors hover:bg-[var(--color-surface-3)]"
          style="color: var(--color-text-muted);"
          onclick={() => (projects.newProjectPrompt = null)}
        >
          Cancel
        </button>
        <button
          type="button"
          class="rounded-xl px-4 py-2 text-sm font-semibold transition-colors disabled:opacity-50"
          style="background: var(--color-accent); color: var(--color-on-accent);"
          disabled={!projects.newProjectNameInput.trim()}
          onclick={() => void projects.confirmNewProjectName()}
        >
          Create Project
        </button>
      </div>
    </div>
  </div>
{/if}

{#if projects.newWorkspacePrompt}
  <div
    class="fixed inset-0 z-[90] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
  >
    <div
      class="w-full max-w-md rounded-2xl border p-6 shadow-2xl"
      style="background: var(--color-surface-2); border-color: var(--color-border);"
      role="dialog"
      aria-label="Name your workspace"
    >
      <h3 class="mb-2 text-base font-semibold" style="color: var(--color-text-primary);">
        Name your workspace
      </h3>
      <p class="mb-4 text-sm leading-relaxed" style="color: var(--color-text-secondary);">
        A workspace folder with this name will be created in {projects.newWorkspacePrompt
          .parentPath}.
      </p>
      <!-- svelte-ignore a11y_autofocus -->
      <input
        type="text"
        class="input mb-4 w-full text-sm"
        bind:value={projects.newWorkspaceNameInput}
        autofocus
        onkeydown={(e) => {
          if (e.key === 'Enter') void projects.confirmNewWorkspaceName();
          if (e.key === 'Escape') projects.newWorkspacePrompt = null;
        }}
      />
      <div class="flex justify-end gap-2">
        <button
          type="button"
          class="rounded-xl px-4 py-2 text-xs font-medium transition-colors hover:bg-[var(--color-surface-3)]"
          style="color: var(--color-text-muted);"
          onclick={() => (projects.newWorkspacePrompt = null)}
        >
          Cancel
        </button>
        <button
          type="button"
          class="rounded-xl px-4 py-2 text-sm font-semibold transition-colors disabled:opacity-50"
          style="background: var(--color-accent); color: var(--color-on-accent);"
          disabled={!projects.newWorkspaceNameInput.trim()}
          onclick={() => void projects.confirmNewWorkspaceName()}
        >
          Create Workspace
        </button>
      </div>
    </div>
  </div>
{/if}

{#if send.agenticConsentPrompt}
  <div
    class="fixed inset-0 z-[90] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
  >
    <div
      class="w-full max-w-md rounded-2xl border p-6 shadow-2xl"
      style="background: var(--color-surface-2); border-color: var(--color-border);"
      role="alertdialog"
      aria-label="Remote CLI model"
    >
      <h3 class="text-base font-semibold mb-2" style="color: var(--color-text-primary);">
        This model runs on {send.agenticConsentPrompt.hostName}
      </h3>
      <p class="text-sm mb-3 leading-relaxed" style="color: var(--color-text-secondary);">
        It's a CLI tool, so it runs on the host's computer — not yours. To do that,
        <strong>your project files are copied to a temporary folder on the host</strong> each turn, the
        CLI edits them there, and the changes are written back to your project here.
      </p>
      <p class="text-xs mb-5 leading-relaxed" style="color: var(--color-text-muted);">
        Only text files are sent (node_modules, .git, and build output are skipped). Regular API
        models never do this — their files stay on your machine.
      </p>
      <div class="flex justify-end gap-2">
        <button
          type="button"
          class="rounded-xl px-4 py-2 text-xs font-medium transition-colors hover:bg-[var(--color-surface-3)]"
          style="color: var(--color-text-muted);"
          onclick={() => (send.agenticConsentPrompt = null)}
        >
          Cancel
        </button>
        <button
          type="button"
          class="rounded-xl px-4 py-2 text-sm font-semibold transition-colors"
          style="background: var(--color-accent); color: var(--color-on-accent);"
          onclick={() => void send.confirmAgenticConsent()}
        >
          Send my files &amp; run
        </button>
      </div>
    </div>
  </div>
{/if}

{#if !isPublicPreview}
  <DeviceNewChat
    onAction={menuActions.handleMenuAction}
    onSelectFolder={projects.handleNativeFolderSelected}
  />
{/if}
{#if showOnboarding}
  <OnboardingWalkthrough
    suspended={showSettings}
    onOpenProviders={() => {
      settingsInitialTab = 'providers';
      settingsInitialAgentSection = undefined;
      showSettings = true;
    }}
    onOpenDevices={() => {
      settingsInitialTab = 'devices';
      settingsInitialAgentSection = undefined;
      showSettings = true;
    }}
  />
{/if}
<PanelErrorBoundary label="Settings">
  {#if settingsDrawerComponent && !isPublicPreview}
    {@const LazySettingsDrawer = settingsDrawerComponent}
    <LazySettingsDrawer
      open={showSettings}
      initialTab={settingsInitialTab}
      initialAgentSection={settingsInitialAgentSection}
      onClose={() => {
        showSettings = false;
        settingsInitialTab = undefined;
        settingsInitialAgentSection = undefined;
      }}
    />
  {/if}
</PanelErrorBoundary>
<PanelErrorBoundary label="Command palette">
  {#if !isPublicPreview}
    <CommandPalette bind:open={showCommandPalette} onAction={menuActions.handleMenuAction} />
  {/if}
</PanelErrorBoundary>
<ToastContainer />
