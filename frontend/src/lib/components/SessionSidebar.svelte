<script module lang="ts">
  // Both sidebar instances (desktop and the mobile overlay) hear the page
  // level archive chord. The event object is shared, so handled events are
  // remembered here and answered once.
  const handledArchiveChatEvents = new WeakSet<object>();
  // Same dedup for the Mod+digit chat jump, for the same reason.
  const handledJumpChatEvents = new WeakSet<object>();
</script>

<script lang="ts">
  import { visibleInterval } from '$lib/utils/visible-interval';
  import { normalizeBillingDisplay } from '@koryphaios/shared';
  import { onDestroy, onMount, untrack } from 'svelte';
  import { useNow } from '$lib/utils/now-signal.svelte';
  import { sessionStore } from '$lib/stores/sessions.svelte';
  import { shortcutStore } from '$lib/stores/shortcuts.svelte';
  import { wsStore } from '$lib/stores/websocket.svelte';
  import { toastStore } from '$lib/stores/toast.svelte';
  import {
    projectIdentityProjection,
    projectStore,
    projectDisplayName,
  } from '$lib/stores/project.svelte';
  import { sameProjectPath } from '$lib/utils/project-path';
  import { collaborationStore } from '$lib/stores/collaboration.svelte';
  import JoinedTeamTree from './JoinedTeamTree.svelte';
  import { deviceStore } from '$lib/stores/devices.svelte';
  import SidebarMachines from './sidebar/SidebarMachines.svelte';
  import { workspaceTarget } from '$lib/stores/sidebar-identity.svelte';
  import { isGuidedDemo, isPublicPreview, PUBLIC_PREVIEW_NOTICE } from '$lib/demo-flags';
  import { apiFetch } from '$lib/api.svelte';
  import { apiUrl } from '$lib/utils/api-url';
  import MessageSquare from 'lucide-svelte/icons/message-square';
  import UserPlus from 'lucide-svelte/icons/user-plus';
  import ProjectIconContextMenu from './ProjectIconContextMenu.svelte';
  import ChatActionsMenu from './ChatActionsMenu.svelte';
  import type { LineageRow } from '$lib/utils/session-lineage';
  import { buildLineageRows } from '$lib/utils/session-lineage';
  import {
    chatIdForDigit,
    isEditableTarget,
    pickMostVisibleProject,
    type ProjectVisibility,
  } from '$lib/utils/shortcut-chat-jump';
  import { copyText } from '$lib/utils/clipboard';
  import {
    chatSidebarPrefs,
    projectSidebarPrefs,
    projectOrderPrefs,
    chatOrderPrefs,
    workspaceOrderPrefs,
  } from '$lib/stores/project-sidebar-prefs.svelte';
  import WorkspaceIconContextMenu from './WorkspaceIconContextMenu.svelte';
  import ConfirmDialog from './ConfirmDialog.svelte';
  import { goalStore } from '$lib/stores/goals.svelte';
  import {
    isSessionActionWarningSuppressed,
    suppressSessionActionWarning,
  } from '$lib/stores/session-action-warnings';
  import {
    sessionLifecycleConfirmLabel,
    sessionLifecycleTitle,
    sessionLifecycleWarning,
    type SessionLifecycleAction,
  } from '$lib/utils/session-lifecycle-warning';
  import type { Session } from '@koryphaios/shared';
  import { ChatUnreadTracker } from '$lib/utils/chat-unread';
  import {
    statusCategoryForAgentStatus,
    statusSliceCounts,
    type StatusSlice,
  } from '$lib/utils/status-pie';
  import SessionChatRow from './sidebar/SessionChatRow.svelte';
  import SessionStatusDetail from './sidebar/SessionStatusDetail.svelte';
  import SidebarToolbar from './sidebar/SidebarToolbar.svelte';
  import SessionProjectTree from './sidebar/SessionProjectTree.svelte';
  import { createCostPopover } from './sidebar/cost-popover.svelte';
  import { createStatusPopover } from './sidebar/status-popover.svelte';
  import {
    dropEdgeForPointer,
    isSessionStopped,
    projectIconMenuId,
    reorderIdsByEdge,
    workspaceIconMenuId,
    type DropEdge,
  } from './sidebar/sidebar-utils';
  import type {
    ProjectIconMenuState,
    ProjectSessionGroup,
    RecentProject,
    SessionBillingSummary,
  } from './sidebar/types';

  const SESSION_BILLING_PREFERENCES_STORAGE_KEY = 'koryphaios-billing-preferences-v1';

  interface Props {
    currentSessionId?: string;
    recentProjects?: RecentProject[];
    onAction?: (action: string) => void | Promise<void>;
  }

  let { currentSessionId = $bindable(''), recentProjects = [], onAction }: Props = $props();

  let editingId = $state<string>('');
  let editTitle = $state<string>('');
  let editError = $state<boolean>(false);
  // One pending lifecycle action drives one warning screen: archiving and
  // deleting show the same warning with a different verb.
  let pendingLifecycle = $state<{ action: SessionLifecycleAction; id: string } | null>(null);
  let suppressLifecycleWarning = $state<boolean>(false);
  let archivingId = $state<string>('');
  let creatingProjectPath = $state<string | null>(null);
  let removeProjectPath = $state<string | null>(null);
  // Confirmation state for deleting all chats in a project from the icon menu.
  let confirmDeleteChats = $state<boolean>(false);
  let deleteChatsProjectPath = $state<string>('');
  let deleteChatsProjectName = $state<string>('');
  let deleteChatsCount = $state<number>(0);
  // Press-and-hold drag reordering state. A normal primary press that is held
  // (or moved) starts a drag; right-clicks are ignored. Every level of the
  // sidebar tree — workspaces, projects and chats — shares this controller.
  type DragItem =
    | { kind: 'chat'; projectPath: string; sessionId: string }
    | { kind: 'project'; workspacePath: string; projectPath: string }
    | { kind: 'workspace'; workspacePath: string };
  interface DragOverChat {
    projectPath: string;
    sessionId: string;
    edge: DropEdge;
  }
  interface DragOverProject {
    path: string;
    edge: DropEdge;
  }
  interface DragOverWorkspace {
    path: string;
    edge: DropEdge;
  }
  let draggedProjectPath = $state<string | null>(null);
  let dragOverProject = $state<DragOverProject | null>(null);
  let draggedChat = $state<{ projectPath: string; sessionId: string } | null>(null);
  let dragOverChat = $state<DragOverChat | null>(null);
  let draggedWorkspacePath = $state<string | null>(null);
  let dragOverWorkspace = $state<DragOverWorkspace | null>(null);
  let chatActionsMenu = $state<{
    id: string;
    sessionId: string;
    chatTitle: string;
    unread: boolean;
    x: number;
    y: number;
    returnFocus: HTMLElement | null;
  } | null>(null);

  function openChatActionsMenu(event: MouseEvent, session: Session) {
    event.preventDefault();
    event.stopPropagation();
    const trigger = event.currentTarget as HTMLElement;
    const rect = trigger.getBoundingClientRect();
    chatActionsMenu = {
      id: `chat-actions-${session.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`,
      sessionId: session.id,
      chatTitle: session.title,
      unread: unreadSessionIds.has(session.id),
      x: rect.right - 240,
      y: rect.bottom + 4,
      returnFocus: trigger,
    };
  }

  function openChatActionsContextMenu(event: MouseEvent, session: Session) {
    if (isGuidedDemo) return;
    event.preventDefault();
    event.stopPropagation();
    chatActionsMenu = {
      id: `chat-actions-${session.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`,
      sessionId: session.id,
      chatTitle: session.title,
      unread: unreadSessionIds.has(session.id),
      x: event.clientX,
      y: event.clientY,
      returnFocus: (event.currentTarget as HTMLElement | null)?.closest('button[aria-haspopup="menu"]') ?? null,
    };
  }

  function openChatActionsMenuFromKeyboard(event: KeyboardEvent, session: Session) {
    if (isGuidedDemo) return;
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
    event.preventDefault();
    event.stopPropagation();
    const trigger = event.currentTarget as HTMLElement;
    const rect = trigger.getBoundingClientRect();
    chatActionsMenu = {
      id: `chat-actions-${session.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`,
      sessionId: session.id,
      chatTitle: session.title,
      unread: unreadSessionIds.has(session.id),
      x: rect.left,
      y: rect.bottom + 4,
      returnFocus: trigger,
    };
  }

  function handleChatAction(action: string) {
    const target = chatActionsMenu;
    if (!target) return;
    const { sessionId, chatTitle } = target;
    if (action === 'rename') {
      startRename(sessionId, chatTitle);
      return;
    }
    if (action === 'copy_id') {
      void copyText(sessionId).then(
        () => toastStore.success('Chat ID copied'),
        () => toastStore.error('Could not copy the chat ID'),
      );
      return;
    }
    if (action === 'mark_read') {
      if (unreadTracker.clear(sessionId)) unreadSessionIds = new Set(unreadTracker.unread);
      return;
    }
    if (action === 'mark_unread') {
      if (unreadTracker.markUnread(sessionId)) unreadSessionIds = new Set(unreadTracker.unread);
      return;
    }
    if (action === 'archive') {
      void handleArchive(new MouseEvent('click'), sessionId);
      return;
    }
    if (action === 'delete') {
      confirmDelete(new MouseEvent('click'), sessionId);
    }
  }
  let showTeamSidebarShortcut = $state(false);
  let goalClock = $state(Date.now());
  // Chats whose forks / agent-created children are folded away in the sidebar.
  let collapsedLineageIds = $state<Set<string>>(new Set());
  function toggleLineage(sessionId: string) {
    const next = new Set(collapsedLineageIds);
    if (next.has(sessionId)) next.delete(sessionId);
    else next.add(sessionId);
    collapsedLineageIds = next;
  }

  /**
   * Mod+1..9 jump: open the nth most recent chat in the project most on
   * screen in this sidebar. Rects are measured at press time against this
   * instance's scroll container, so no observer bookkeeping can go stale.
   * The digit walks the same lineage-flattened order the rows render in.
   * Opening goes through the sidebar's own select path so per-chat state
   * (permission mode, goal scoping, composer drafts) stays contained.
   */
  function handleJumpToChatChord(e: KeyboardEvent) {
    if (handledJumpChatEvents.has(e)) return;
    // The user's binding for the digit wins: a rebound chord still jumps,
    // and the built-in Mod+digit only fires while it is the bound chord.
    let digit: number | null = null;
    for (let candidate = 1; candidate <= 9; candidate++) {
      if (shortcutStore.matches(`jump_to_chat_${candidate}`, e)) {
        digit = candidate;
        break;
      }
    }
    if (digit === null) return;
    // Repeats and IME composition never jump, even on a rebound chord.
    if (e.repeat || e.isComposing) return;
    if (isEditableTarget(e.target)) return;
    // A modal owns the keyboard; jumping chats under it would be a surprise.
    if (document.querySelector('[aria-modal="true"]')) return;

    const container = treeScrollContainer;
    if (!container) return;
    const containerRect = container.getBoundingClientRect();
    if (containerRect.height === 0 || containerRect.width === 0) return;

    const activeKey =
      projectGroups.find((project) =>
        project.sessions.some((session) => session.id === sessionStore.activeSessionId),
      )?.key ?? null;

    const candidates: ProjectVisibility[] = [];
    for (const project of projectGroups) {
      const section = container.querySelector<HTMLElement>(
        `[data-project-key="${CSS.escape(project.key)}"]`,
      );
      if (!section) continue;
      const rect = section.getBoundingClientRect();
      if (rect.height === 0) continue;
      const chatIds = buildLineageRows(
        project.sessions.filter((session) => !chatSidebarPrefs.isPinned(session.id)),
        collapsedLineageIds,
      ).map((row) => row.session.id);
      if (chatIds.length === 0) continue;
      candidates.push({ projectKey: project.key, rect, chatIds });
    }

    const winner = pickMostVisibleProject(candidates, containerRect, activeKey);
    if (!winner) return;
    const targetId = chatIdForDigit(
      winner.chatIds,
      digit,
      sessionStore.activeSessionId || null,
    );
    if (!targetId) return;

    handledJumpChatEvents.add(e);
    e.preventDefault();
    void selectSession(targetId);
  }
  let collapsedWorkspaceRoot = $state<string | null>(null);
  /** The scroll container project sections are measured against at press time. */
  let treeScrollContainer: HTMLElement | undefined = $state();
  let sessionBilling = $state<Record<string, SessionBillingSummary>>({});
  /** True once the first session-costs payload has landed, so an absent session
   *  means "no metered spend" rather than "not loaded yet". */
  let sessionBillingLoaded = $state(false);
  /** One controller per mounted sidebar instance: the sidebar renders twice
   *  (mobile overlay + desktop nav), so popover exclusivity must be
   *  per-instance state, not a module singleton. */
  const costPopover = createCostPopover();
  const statusPopover = createStatusPopover();

  // "New activity" markers for chats whose turn settled while another chat
  // was open. View state only; opening the chat clears it.
  const unreadTracker = new ChatUnreadTracker();
  let unreadSessionIds = $state<ReadonlySet<string>>(new Set());
  $effect(() => {
    const openId = collaborationStore.activeJoinedSession ? null : sessionStore.activeSessionId;
    let changed = unreadTracker.retain(sessionStore.sessions.map((session) => session.id));
    for (const session of sessionStore.sessions) {
      const status = wsStore.getManagerStatusForSession(session.id);
      if (unreadTracker.observe(session.id, status, session.id === openId)) changed = true;
    }
    if (changed) unreadSessionIds = new Set(unreadTracker.unread);
  });
  // Keep only identity, never a snapshot of reactive project membership/status.
  let statusDetailProjectKey = $state<string | null>(null);
  let billingExcludedProviders = $state<string[]>([]);
  let showSubscriptionApiEquivalent = $state(normalizeBillingDisplay(undefined).showSubscriptionApiEquivalent);
  let billingRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  /** Coalesces the burst of usage events a single turn emits into one read. */
  const BILLING_USAGE_REFRESH_DEBOUNCE_MS = 400;
  let projectIconContextMenu = $state<ProjectIconMenuState | null>(null);
  let workspaceIconContextMenu = $state<{
    id: string;
    workspaceName: string;
    workspacePath: string;
    x: number;
    y: number;
    expanded: boolean;
    returnFocus: HTMLElement | null;
  } | null>(null);
  const TEAM_UI_PREFERENCES_STORAGE_KEY = 'koryphaios-team-ui-preferences-v1';
  const nowClock = useNow();
  $effect(() => {
    goalClock = nowClock.now;
  });
  // Track which session we last loaded feed for, so we load when active changes (e.g. new session from +)
  let lastLoadedSessionId = $state<string>('');

  function loadSidebarBillingPreferences() {
    if (isPublicPreview || typeof localStorage === 'undefined') return;
    try {
      const parsed = JSON.parse(
        localStorage.getItem(SESSION_BILLING_PREFERENCES_STORAGE_KEY) ?? '{}',
      ) as {
        excludedProviders?: string[];
        showSubscriptionApiEquivalent?: boolean;
      };
      billingExcludedProviders = Array.isArray(parsed.excludedProviders)
        ? parsed.excludedProviders.filter((provider) => typeof provider === 'string')
        : [];
      showSubscriptionApiEquivalent = normalizeBillingDisplay(parsed).showSubscriptionApiEquivalent;
    } catch {
      billingExcludedProviders = [];
      showSubscriptionApiEquivalent = normalizeBillingDisplay(undefined).showSubscriptionApiEquivalent;
    }
  }

  function loadTeamUiPreferences() {
    if (isPublicPreview || typeof localStorage === 'undefined') return;
    try {
      const parsed = JSON.parse(localStorage.getItem(TEAM_UI_PREFERENCES_STORAGE_KEY) ?? '{}') as {
        showTeamSidebarShortcut?: boolean;
      };
      showTeamSidebarShortcut = parsed.showTeamSidebarShortcut === true;
    } catch {
      showTeamSidebarShortcut = false;
    }
  }


  function sidebarBillingPath(path: string): string {
    const params = new URLSearchParams();
    for (const provider of billingExcludedProviders) params.append('excludeProvider', provider);
    const query = params.toString();
    return `${path}${query ? `?${query}` : ''}`;
  }

  /** The one read of session spend. Rows and the tracked-spend card render this
   *  exact payload, so a session shows one price on both surfaces. A second,
   *  separately-timed read is how the card and the row drifted apart. */
  async function loadSessionBilling() {
    try {
      const response = await apiFetch(
        apiUrl(sidebarBillingPath('/api/billing/session-costs')),
        {},
        3_000,
      );
      if (!response.ok) return;
      const payload = await response.json();
      if (!payload?.ok || !payload.sessions) return;
      sessionBilling = payload.sessions;
      sessionBillingLoaded = true;
    } catch {
      // Supplemental UI: preserve last-known-good costs on transient failures.
    }
  }

  onMount(() => {
    if (!goalStore.loaded) void goalStore.refresh();
    loadSidebarBillingPreferences();
    loadTeamUiPreferences();
    void loadSessionBilling();
    // Page-level archive chord (Mod+Shift+A by default). Both sidebar
    // instances hear it; the module-level WeakSet answers it once.
    const handleArchiveChord = (e: KeyboardEvent) => {
      if (isPublicPreview) return;
      if (!shortcutStore.matches('archive_session', e)) return;
      const target = e.target;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLElement && target.isContentEditable)
      ) {
        return;
      }
      const id = sessionStore.activeSessionId;
      if (!id) return;
      if (handledArchiveChatEvents.has(e)) return;
      handledArchiveChatEvents.add(e);
      e.preventDefault();
      void handleArchive(new MouseEvent('click'), id);
    };
    window.addEventListener('keydown', handleArchiveChord);
    window.addEventListener('keydown', handleJumpToChatChord);
    const handleBillingPreferencesChanged = () => {
      loadSidebarBillingPreferences();
      void loadSessionBilling();
    };
    const handleTeamUiPreferencesChanged = () => loadTeamUiPreferences();
    /** Spend is written when a turn reports usage, not on a clock. Refreshing
     *  from that signal keeps the price current at the moment it changes, so the
     *  poll interval below is only a fallback for other writers (reprice, other
     *  windows, CLI usage imports). */
    const handleUsageChanged = () => {
      if (billingRefreshTimer) return;
      billingRefreshTimer = setTimeout(() => {
        billingRefreshTimer = null;
        void loadSessionBilling();
      }, BILLING_USAGE_REFRESH_DEBOUNCE_MS);
    };
    window.addEventListener('kory:usage-changed', handleUsageChanged);
    window.addEventListener('kory:billing-preferences-changed', handleBillingPreferencesChanged);
    window.addEventListener('kory:team-ui-preferences-changed', handleTeamUiPreferencesChanged);
    const stopBillingPoll = visibleInterval(loadSessionBilling, 15_000);
    return () => {
      nowClock.unsubscribe();
      costPopover.destroy();
      stopBillingPoll();
      if (billingRefreshTimer) clearTimeout(billingRefreshTimer);
      window.removeEventListener('keydown', handleArchiveChord);
      window.removeEventListener('keydown', handleJumpToChatChord);
      window.removeEventListener('kory:usage-changed', handleUsageChanged);
      window.removeEventListener(
        'kory:billing-preferences-changed',
        handleBillingPreferencesChanged,
      );
      window.removeEventListener(
        'kory:team-ui-preferences-changed',
        handleTeamUiPreferencesChanged,
      );
    };
  });

  const sidebarSessions = $derived.by(() => {
    const query = sessionStore.searchQuery.trim().toLowerCase();
    const localSessions = sessionStore.sessions.filter(
      (session) => !session.id.startsWith('linked-') && !session.temporarySideChat,
    );
    if (!query) return localSessions;
    return localSessions.filter((session) => {
      const path = session.workingDirectory ?? '';
      return (
        session.title.toLowerCase().includes(query) ||
        path.toLowerCase().includes(query) ||
        projectDisplayName(path).toLowerCase().includes(query)
      );
    });
  });

  const activeSession = $derived(
    sessionStore.sessions.find((session) => session.id === sessionStore.activeSessionId),
  );
  const activeSessionIsNew = $derived(activeSession?.messageCount === 0);
  const activeSessionFolder = $derived(activeSession?.workingDirectory?.trim() ?? '');

  function isNewChatBlockedForFolder(folder: string): boolean {
    return activeSessionIsNew && activeSessionFolder === folder.trim();
  }

  function statusSlicesForSessions(sessions: Session[]): StatusSlice[] {
    // The pie represents chats, not retained worker cards from earlier turns.
    // Canonical run outcomes include failure/cancellation and survive navigation.
    return statusSliceCounts(sessions, (session) =>
      isSessionStopped(session.id)
        ? 'cancelled'
        : statusCategoryForAgentStatus(wsStore.getManagerStatusForSession(session.id)),
    );
  }

  const WORKSPACE_ROOT_KEY = '__workspace_root__';

  const projectGroups = $derived.by(() => {
    const workspaceRoot = projectStore.workspaceRoot;
    const sessionsByProject = new Map<
      string,
      {
        label: string;
        path: string;
        sessions: Session[];
        latestActivity: number;
        isWorkspaceRoot?: boolean;
      }
    >();

    // Candidate project folders come from the workspace listing. A closed
    // project is filtered out by the store, and a folder that was never opened
    // stays out of the sidebar so empty folders cannot bury real chats.
    for (const project of projectStore.workspaceProjects ?? []) {
      if (projectStore.isProjectHidden(project.path)) continue;
      sessionsByProject.set(project.path, {
        label: project.name,
        path: project.path,
        sessions: [],
        latestActivity: project.modifiedAt,
      });
    }

    for (const session of sidebarSessions) {
      const path = session.workingDirectory?.trim() ?? '';
      // A closed project takes its chats out of the sidebar with it. The chats
      // are kept, so reopening the project lists them again.
      if (path && projectStore.isProjectHidden(path)) continue;
      // A chat rooted at the workspace itself (or with no working directory)
      // belongs to the workspace node, not to a synthetic "Workspace root"
      // folder nested inside it.
      if (workspaceRoot && (!path || path === workspaceRoot)) {
        const root = sessionsByProject.get(WORKSPACE_ROOT_KEY);
        if (root) {
          root.sessions.push(session);
          root.latestActivity = Math.max(root.latestActivity, session.updatedAt);
        } else {
          sessionsByProject.set(WORKSPACE_ROOT_KEY, {
            label: '',
            path: workspaceRoot,
            sessions: [session],
            latestActivity: session.updatedAt,
            isWorkspaceRoot: true,
          });
        }
        continue;
      }

      const key = path || '__workspace__';
      const existing = sessionsByProject.get(key);
      if (existing) {
        existing.sessions.push(session);
        existing.latestActivity = Math.max(existing.latestActivity, session.updatedAt);
        continue;
      }

      const knownProject = projectStore.workspaceProjects?.find((project) =>
        sameProjectPath(project.path, path),
      );
      const workspaceLabel = workspaceRoot ? projectDisplayName(workspaceRoot) : 'Workspace';
      sessionsByProject.set(key, {
        label: knownProject?.name || projectDisplayName(path) || workspaceLabel,
        path,
        sessions: [session],
        latestActivity: session.updatedAt,
      });
    }

    // Drop folders that were never opened and never received a chat, unless the
    // reader is currently inside one. A project stays listed after its chats
    // are deleted: only closing the project removes it.
    for (const [key, project] of [...sessionsByProject]) {
      if (
        !project.isWorkspaceRoot &&
        project.sessions.length === 0 &&
        !sameProjectPath(project.path, projectStore.currentPath) &&
        !projectStore.isProjectOpened(project.path)
      ) {
        sessionsByProject.delete(key);
      }
    }

    return [...sessionsByProject.entries()]
      .map(([key, project]) => {
        // Apply custom chat order within this project. A chat created since the
        // order was saved stays on top (newest first) so a new chat is always
        // visible immediately instead of sinking below every ordered chat.
        const chatOrd = chatOrderPrefs.getOrder(project.path);
        if (chatOrd.length) {
          const rank = new Map(chatOrd.map((id, index) => [id, index]));
          project.sessions.sort((a, b) => {
            const ai = rank.get(a.id);
            const bi = rank.get(b.id);
            if (ai !== undefined && bi !== undefined) return ai - bi;
            if (ai === undefined && bi === undefined) return b.updatedAt - a.updatedAt;
            return ai === undefined ? -1 : 1;
          });
        }
        const statusSlices = statusSlicesForSessions(project.sessions);
        const workspaceEntry = projectStore.workspaceProjects?.find(
          (entry) => entry.path === project.path,
        );
        const projectIdentity = project.isWorkspaceRoot
          ? undefined
          : projectIdentityProjection(
              workspaceEntry ?? {
                path: project.path,
                name: project.label || projectDisplayName(project.path),
                modifiedAt: project.latestActivity,
              },
            );
        return {
          key,
          ...project,
          label: projectIdentity?.identity.name ?? project.label,
          statusSlices,
          runningCount: statusSlices.find((slice) => slice.key === 'running')?.count ?? 0,
          failedCount: statusSlices.find((slice) => slice.key === 'failed')?.count ?? 0,
          compactingCount: statusSlices.find((slice) => slice.key === 'compacting')?.count ?? 0,
          projectIdentity,
        };
      })
      .sort((left, right) => {
        // Pinned projects stay at the top of the list.
        const leftPinned = projectSidebarPrefs.isPinned(left.path) ? 1 : 0;
        const rightPinned = projectSidebarPrefs.isPinned(right.path) ? 1 : 0;
        if (leftPinned !== rightPinned) return rightPinned - leftPinned;
        // Custom drag-and-drop order, if set.
        const order = projectOrderPrefs.getOrder();
        if (order.length) {
          const li = order.indexOf(left.path);
          const ri = order.indexOf(right.path);
          if (li !== -1 && ri !== -1) return li - ri;
          if (li !== -1) return -1;
          if (ri !== -1) return 1;
        }
        if (sameProjectPath(left.path, projectStore.currentPath)) return -1;
        if (sameProjectPath(right.path, projectStore.currentPath)) return 1;
        return right.latestActivity - left.latestActivity;
      });
  });

  const pinnedChats = $derived(
    sidebarSessions.filter((session) => chatSidebarPrefs.isPinned(session.id)),
  );
  const statusDetailProject = $derived(
    projectGroups.find((project) => project.key === statusDetailProjectKey) ?? null,
  );
  $effect(() => {
    if (statusDetailProjectKey !== null && !statusDetailProject) statusDetailProjectKey = null;
  });

  function isWorkspaceExpanded(): boolean {
    const root = projectStore.workspaceRoot;
    return !root || Boolean(sessionStore.searchQuery.trim()) || collapsedWorkspaceRoot !== root;
  }

  function openProjectIconContextMenu(
    event: MouseEvent,
    project: ProjectSessionGroup,
    returnFocus?: HTMLElement | null,
  ) {
    event.preventDefault();
    event.stopPropagation();
    projectIconContextMenu = {
      id: projectIconMenuId(project.path),
      projectName: project.label,
      projectPath: project.path,
      x: event.clientX,
      y: event.clientY,
      returnFocus:
        returnFocus ?? (event.currentTarget as HTMLElement | null)?.closest('button') ?? null,
    };
  }

  function openProjectIconContextMenuFromKeyboard(
    event: KeyboardEvent,
    project: ProjectSessionGroup,
  ) {
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
    event.preventDefault();
    event.stopPropagation();
    const trigger = event.currentTarget as HTMLElement;
    const rect = trigger.getBoundingClientRect();
    projectIconContextMenu = {
      id: projectIconMenuId(project.path),
      projectName: project.label,
      projectPath: project.path,
      x: rect.left,
      y: rect.bottom + 4,
      returnFocus: trigger,
    };
  }

  function closeProjectIconContextMenu() {
    projectIconContextMenu = null;
  }

  function handleProjectIconContextAction(action: string) {
    // The menu encodes its target as `name:<encoded path>`, because these three
    // actions belong to the sidebar (pin, archive-all, close) rather than to the
    // page that owns project identity and navigation.
    const separator = action.indexOf(':');
    const name = separator === -1 ? action : action.slice(0, separator);
    const projectPath = separator === -1 ? '' : decodeURIComponent(action.slice(separator + 1));

    if (isPublicPreview && name !== 'pin_project') {
      toastStore.info('The example project is protected in the public preview.');
      return;
    }

    if (name === 'pin_project') {
      const pinned = projectSidebarPrefs.togglePin(projectPath);
      toastStore.success(
        `${projectDisplayName(projectPath)} ${pinned ? 'pinned' : 'unpinned'}`,
      );
      return;
    }

    if (name === 'archive_project_chats') {
      void archiveProjectChats(projectPath);
      return;
    }

    if (name === 'close_project') {
      void removeProjectFromSidebar(projectPath);
      return;
    }

    if (name === 'remove_project') {
      void removeProjectFromSidebar(projectPath);
      return;
    }

    if (name === 'delete_project_chats') {
      void confirmDeleteProjectChats(projectPath);
      return;
    }

    if (onAction) void onAction(action);
  }

  async function confirmDeleteProjectChats(projectPath: string) {
    const project = projectGroups.find((p) => p.path === projectPath);
    const deletable = project?.sessions.filter((session) => !session.archivedAt) ?? [];
    if (deletable.length === 0) {
      toastStore.info(`No chats to delete in ${projectDisplayName(projectPath)}`);
      return;
    }
    deleteChatsProjectPath = projectPath;
    deleteChatsProjectName = projectDisplayName(projectPath);
    deleteChatsCount = deletable.length;
    confirmDeleteChats = true;
  }

  async function deleteProjectChats(projectPath: string) {
    const project = projectGroups.find((p) => p.path === projectPath);
    const deletable = project?.sessions.filter((session) => !session.archivedAt) ?? [];
    let deleted = 0;
    for (const session of deletable) {
      if (await sessionStore.deleteSession(session.id)) deleted += 1;
    }
    if (deleted > 0) {
      toastStore.success(
        `Deleted ${deleted} ${deleted === 1 ? 'chat' : 'chats'} in ${projectDisplayName(projectPath)}`,
      );
    }
    confirmDeleteChats = false;
    deleteChatsProjectPath = '';
    deleteChatsProjectName = '';
    deleteChatsCount = 0;
  }

  async function archiveProjectChats(projectPath: string) {
    const chats =
      projectGroups.find((project) => project.path === projectPath)?.sessions ?? [];
    const archivable = chats.filter((session) => !session.archivedAt);
    if (archivable.length === 0) {
      toastStore.info(`No chats to archive in ${projectDisplayName(projectPath)}`);
      return;
    }
    let archived = 0;
    for (const session of archivable) {
      if (await sessionStore.archiveSession(session.id)) archived += 1;
    }
    if (archived > 0) {
      toastStore.success(
        `Archived ${archived} ${archived === 1 ? 'chat' : 'chats'} in ${projectDisplayName(projectPath)}`,
      );
    }
  }

  /** Close a project the sidebar opened. Its folder, files and chats are left
   *  alone — this only stops the sidebar from listing it. */
  async function removeProjectFromSidebar(projectPath: string) {
    removeProjectPath = projectPath;
    try {
      const res = await apiFetch(apiUrl('/api/workspace/projects/close'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: projectPath }),
      });
      if (!res.ok) {
        // The server names the reason (an unavailable folder, for instance);
        // a bare status code leaves the user with nothing to act on.
        const payload = (await res.json().catch(() => null)) as { error?: unknown } | null;
        const reason = typeof payload?.error === 'string' ? payload.error.trim() : '';
        throw new Error(reason || `Close project failed (${res.status})`);
      }
      projectStore.removeProject(projectPath);
      toastStore.success(`Removed ${projectDisplayName(projectPath)} from the sidebar`);
    } catch (err: unknown) {
      toastStore.error(
        err instanceof Error ? err.message : 'Could not remove that project',
      );
    } finally {
      removeProjectPath = null;
    }
  }

  // Press-and-hold drag reordering. The library-level drag events on the rows
  // were unreliable because the rows are buttons with full-size overlays, so
  // this uses pointer events instead: press (primary button only), hold or
  // move past a small threshold, then drop before/after the row under the
  // pointer. A click that never moved is left alone.
  const PRESS_DRAG_HOLD_MS = 180;
  const PRESS_DRAG_START_DISTANCE_PX = 6;
  const DRAG_AUTOSCROLL_EDGE_PX = 28;
  const DRAG_AUTOSCROLL_STEP_PX = 10;

  interface PressState {
    item: DragItem;
    pointerId: number;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    active: boolean;
    moved: boolean;
    timer: ReturnType<typeof setTimeout> | null;
    scrollContainer: HTMLElement | null;
    autoScrollFrame: number | null;
  }

  let pressState: PressState | null = null;
  let previousBodyUserSelect: string | null = null;
  let previousBodyCursor: string | null = null;
  let swallowClickHandler: ((event: MouseEvent) => void) | null = null;
  let swallowClickTimer: ReturnType<typeof setTimeout> | null = null;

  function cleanupClickSwallow() {
    if (swallowClickHandler) {
      window.removeEventListener('click', swallowClickHandler, true);
      swallowClickHandler = null;
    }
    if (swallowClickTimer) {
      clearTimeout(swallowClickTimer);
      swallowClickTimer = null;
    }
  }

  /** After a real drag, the browser still fires a click on the row that was
   *  pressed. Swallow that one click so rearranging never also opens a chat or
   *  collapses a project. */
  function swallowNextClick() {
    cleanupClickSwallow();
    const handler = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      cleanupClickSwallow();
    };
    swallowClickHandler = handler;
    window.addEventListener('click', handler, true);
    swallowClickTimer = setTimeout(cleanupClickSwallow, 500);
  }

  function clearDropTargets() {
    dragOverChat = null;
    dragOverProject = null;
    dragOverWorkspace = null;
  }

  function setDraggedVisual(item: DragItem | null) {
    draggedChat =
      item?.kind === 'chat'
        ? { projectPath: item.projectPath, sessionId: item.sessionId }
        : null;
    draggedProjectPath = item?.kind === 'project' ? item.projectPath : null;
    draggedWorkspacePath = item?.kind === 'workspace' ? item.workspacePath : null;
  }

  function updateDropTarget(clientX: number, clientY: number) {
    const state = pressState;
    if (!state || !state.active) return;
    const element =
      typeof document.elementFromPoint === 'function'
        ? document.elementFromPoint(clientX, clientY)
        : null;
    const target =
      element instanceof Element
        ? element.closest<HTMLElement>('[data-sidebar-drag-kind]')
        : null;
    if (!target) {
      clearDropTargets();
      return;
    }
    const kind = target.dataset.sidebarDragKind;
    const rect = target.getBoundingClientRect();
    const edge = dropEdgeForPointer(clientY, rect.top, rect.height);
    const item = state.item;

    if (item.kind === 'chat') {
      if (kind !== 'chat') {
        clearDropTargets();
        return;
      }
      const projectPath = target.dataset.sidebarDragProject ?? '';
      const sessionId = target.dataset.sidebarDragId ?? '';
      if (projectPath !== item.projectPath || sessionId === item.sessionId) {
        clearDropTargets();
        return;
      }
      dragOverProject = null;
      dragOverWorkspace = null;
      dragOverChat = { projectPath, sessionId, edge };
      return;
    }

    if (item.kind === 'project') {
      if (kind !== 'project') {
        clearDropTargets();
        return;
      }
      const workspacePath = target.dataset.sidebarDragWorkspace ?? '';
      const projectPath = target.dataset.sidebarDragId ?? '';
      if (workspacePath !== item.workspacePath || projectPath === item.projectPath) {
        clearDropTargets();
        return;
      }
      dragOverChat = null;
      dragOverWorkspace = null;
      dragOverProject = { path: projectPath, edge };
      return;
    }

    if (kind !== 'workspace') {
      clearDropTargets();
      return;
    }
    const workspacePath = target.dataset.sidebarDragId ?? '';
    if (workspacePath === item.workspacePath) {
      clearDropTargets();
      return;
    }
    dragOverChat = null;
    dragOverProject = null;
    dragOverWorkspace = { path: workspacePath, edge };
  }

  function applyDrop(item: DragItem) {
    if (item.kind === 'chat') {
      const target = dragOverChat;
      if (!target) return;
      const group = projectGroups.find((project) => project.path === item.projectPath);
      const liveIds = group?.sessions.map((session) => session.id) ?? [];
      const next = reorderIdsByEdge(
        liveIds,
        chatOrderPrefs.getOrder(item.projectPath),
        item.sessionId,
        target.sessionId,
        target.edge,
        { unorderedFirst: true },
      );
      if (next) chatOrderPrefs.setOrder(item.projectPath, next);
      return;
    }

    if (item.kind === 'project') {
      const target = dragOverProject;
      if (!target) return;
      const livePaths = projectGroups
        .filter((project) => !project.isWorkspaceRoot)
        .map((project) => project.path);
      const next = reorderIdsByEdge(
        livePaths,
        projectOrderPrefs.getOrder(),
        item.projectPath,
        target.path,
        target.edge,
      );
      if (next) projectOrderPrefs.setOrder(next);
      return;
    }

    const target = dragOverWorkspace;
    if (!target) return;
    const livePaths = projectStore.workspaceRoot ? [projectStore.workspaceRoot] : [];
    const next = reorderIdsByEdge(
      livePaths,
      workspaceOrderPrefs.getOrder(),
      item.workspacePath,
      target.path,
      target.edge,
    );
    if (next) workspaceOrderPrefs.setOrder(next);
  }

  function startAutoScroll(state: PressState) {
    if (state.autoScrollFrame !== null || typeof requestAnimationFrame !== 'function') return;
    const tick = () => {
      if (pressState !== state || !state.active) {
        state.autoScrollFrame = null;
        return;
      }
      const container = state.scrollContainer;
      if (container) {
        const rect = container.getBoundingClientRect();
        let delta = 0;
        if (state.lastY >= rect.top && state.lastY < rect.top + DRAG_AUTOSCROLL_EDGE_PX) {
          delta = -DRAG_AUTOSCROLL_STEP_PX;
        } else if (
          state.lastY <= rect.bottom &&
          state.lastY > rect.bottom - DRAG_AUTOSCROLL_EDGE_PX
        ) {
          delta = DRAG_AUTOSCROLL_STEP_PX;
        }
        if (delta !== 0) {
          const before = container.scrollTop;
          container.scrollTop += delta;
          if (container.scrollTop !== before) {
            updateDropTarget(state.lastX, state.lastY);
          }
        }
      }
      state.autoScrollFrame = requestAnimationFrame(tick);
    };
    state.autoScrollFrame = requestAnimationFrame(tick);
  }

  function stopAutoScroll(state: PressState) {
    if (state.autoScrollFrame !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(state.autoScrollFrame);
    }
    state.autoScrollFrame = null;
  }

  function beginPressDrag(state: PressState) {
    if (state.active) return;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    state.active = true;
    setDraggedVisual(state.item);
    previousBodyUserSelect = document.body.style.userSelect;
    previousBodyCursor = document.body.style.cursor;
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'grabbing';
    window.getSelection?.()?.removeAllRanges?.();
    startAutoScroll(state);
    updateDropTarget(state.lastX, state.lastY);
  }

  function endPress(shouldSwallowClick: boolean) {
    const state = pressState;
    if (!state) return;
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    stopAutoScroll(state);
    if (state.active) {
      if (shouldSwallowClick) swallowNextClick();
      if (previousBodyUserSelect !== null) document.body.style.userSelect = previousBodyUserSelect;
      if (previousBodyCursor !== null) document.body.style.cursor = previousBodyCursor;
      previousBodyUserSelect = null;
      previousBodyCursor = null;
      setDraggedVisual(null);
    }
    clearDropTargets();
    pressState = null;
    window.removeEventListener('pointermove', handlePressMove);
    window.removeEventListener('pointerup', handlePressUp);
    window.removeEventListener('pointercancel', handlePressCancel);
    window.removeEventListener('keydown', handlePressKeydown);
    window.removeEventListener('blur', handleWindowBlur);
  }

  function handlePressMove(event: PointerEvent) {
    const state = pressState;
    if (!state || event.pointerId !== state.pointerId) return;
    state.lastX = event.clientX;
    state.lastY = event.clientY;
    if (!state.active) {
      const dx = event.clientX - state.startX;
      const dy = event.clientY - state.startY;
      if (Math.hypot(dx, dy) <= PRESS_DRAG_START_DISTANCE_PX) return;
      beginPressDrag(state);
    }
    if (!state.active) return;
    state.moved = true;
    event.preventDefault();
    updateDropTarget(event.clientX, event.clientY);
  }

  function handlePressUp(event: PointerEvent) {
    const state = pressState;
    if (!state || event.pointerId !== state.pointerId) return;
    if (state.active) {
      updateDropTarget(event.clientX, event.clientY);
      if (state.moved) {
        applyDrop(state.item);
        endPress(true);
        return;
      }
    }
    endPress(false);
  }

  function handlePressCancel(event: PointerEvent) {
    const state = pressState;
    if (!state || event.pointerId !== state.pointerId) return;
    endPress(Boolean(state.active && state.moved));
  }

  function handlePressKeydown(event: KeyboardEvent) {
    if (event.key !== 'Escape' || !pressState) return;
    event.preventDefault();
    endPress(Boolean(pressState.active));
  }

  function handleWindowBlur() {
    if (pressState) endPress(Boolean(pressState.active && pressState.moved));
  }

  function isInteractiveDragControl(target: EventTarget | null, allowedClass: string | null): boolean {
    if (!(target instanceof Element)) return false;
    const control = target.closest('button, [role="button"], a, input, textarea, select');
    if (!control) return false;
    if (control.hasAttribute('data-chat-open')) return false;
    if (allowedClass && control.classList.contains(allowedClass)) return false;
    return true;
  }

  function beginPressTracking(
    event: PointerEvent,
    item: DragItem,
    element: HTMLElement | null,
  ) {
    if (event.button !== 0 || event.isPrimary === false) return;
    if (pressState) endPress(Boolean(pressState.active && pressState.moved));
    cleanupClickSwallow();
    const state: PressState = {
      item,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      active: false,
      moved: false,
      timer: null,
      scrollContainer: element?.closest<HTMLElement>('.session-tree') ?? null,
      autoScrollFrame: null,
    };
    state.timer = setTimeout(() => {
      if (pressState === state && !state.active) beginPressDrag(state);
    }, PRESS_DRAG_HOLD_MS);
    pressState = state;
    window.addEventListener('pointermove', handlePressMove, { passive: false });
    window.addEventListener('pointerup', handlePressUp);
    window.addEventListener('pointercancel', handlePressCancel);
    window.addEventListener('keydown', handlePressKeydown);
    window.addEventListener('blur', handleWindowBlur);
  }

  function onChatPointerDown(event: PointerEvent, projectPath: string, sessionId: string) {
    if (editingId === sessionId) return;
    if (isInteractiveDragControl(event.target, null)) return;
    beginPressTracking(
      event,
      { kind: 'chat', projectPath, sessionId },
      event.currentTarget as HTMLElement | null,
    );
  }

  function onProjectPointerDown(event: PointerEvent, projectPath: string) {
    if (isInteractiveDragControl(event.target, 'project-row')) return;
    beginPressTracking(
      event,
      { kind: 'project', workspacePath: projectStore.workspaceRoot ?? '', projectPath },
      event.currentTarget as HTMLElement | null,
    );
  }

  function onWorkspacePointerDown(event: PointerEvent, workspacePath: string) {
    if (isInteractiveDragControl(event.target, 'workspace-row')) return;
    beginPressTracking(
      event,
      { kind: 'workspace', workspacePath },
      event.currentTarget as HTMLElement | null,
    );
  }

  onDestroy(() => {
    endPress(false);
    cleanupClickSwallow();
  });

  function openWorkspaceIconContextMenu(event: MouseEvent, returnFocus?: HTMLElement | null) {
    const workspacePath = projectStore.workspaceRoot;
    if (!workspacePath) return;
    event.preventDefault();
    event.stopPropagation();
    workspaceIconContextMenu = {
      id: workspaceIconMenuId(workspacePath),
      workspaceName: workspaceTarget(workspacePath).identity.name,
      workspacePath,
      x: event.clientX,
      y: event.clientY,
      expanded: isWorkspaceExpanded(),
      returnFocus:
        returnFocus ?? (event.currentTarget as HTMLElement | null)?.closest('button') ?? null,
    };
  }

  function openWorkspaceIconContextMenuFromKeyboard(event: KeyboardEvent) {
    const workspacePath = projectStore.workspaceRoot;
    if (!workspacePath || (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10'))) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const trigger = event.currentTarget as HTMLElement;
    const rect = trigger.getBoundingClientRect();
    workspaceIconContextMenu = {
      id: workspaceIconMenuId(workspacePath),
      workspaceName: workspaceTarget(workspacePath).identity.name,
      workspacePath,
      x: rect.left,
      y: rect.bottom + 4,
      expanded: isWorkspaceExpanded(),
      returnFocus: trigger.closest('button'),
    };
  }

  function closeWorkspaceIconContextMenu() {
    workspaceIconContextMenu = null;
  }

  function handleWorkspaceIconContextAction(action: string) {
    if (action === 'workspace_appearance' && workspaceIconContextMenu) {
      void onAction?.('edit_appearance:' + workspaceTarget(workspaceIconContextMenu.workspacePath).key);
      return;
    }
    if (action === 'workspace_toggle') {
      toggleWorkspace();
      return;
    }
    if (action === 'workspace_new_chat') {
      requestWorkspaceNewChat();
      return;
    }
    if (onAction) void onAction(action);
  }

  /** Chats rooted at the workspace are created from the workspace new-chat
   *  screen (which can target a project folder), never directly from here. */
  /** Re-parent a node under <body> so its stacking context is the document's.
   *  The chat row isolates and the sidebar nav is promoted by `will-change`,
   *  so a card nested inside them can never paint above the chat column no
   *  matter how high its own z-index is. */
  function portalToBody(node: HTMLElement) {
    if (typeof document === 'undefined') return {};
    document.body.appendChild(node);
    return {
      destroy() {
        costPopover.cancelClose();
        node.remove();
      },
    };
  }

  /** Clicking the tracked price — or the card it opens — takes the user to the
   *  billing section in Settings, where these numbers can actually be acted on. */
  function openBillingSettings() {
    costPopover.close();
    if (onAction) void onAction('open_settings_billing');
  }

  function requestWorkspaceNewChat() {
    if (isGuidedDemo) return;
    if (isPublicPreview) {
      toastStore.info(PUBLIC_PREVIEW_NOTICE);
      return;
    }
    window.dispatchEvent(new CustomEvent('kory:workspace-new-chat'));
  }

  function toggleWorkspace() {
    const root = projectStore.workspaceRoot;
    if (!root) return;
    collapsedWorkspaceRoot = collapsedWorkspaceRoot === root ? null : root;
  }

  // The per-chat goal chip is a redirect: it opens the chat and hands the goal
  // to the Goal Mode bubble above the composer, which is where all goal detail
  // is shown.
  function openSessionGoal(sessionId: string, goalId: string) {
    void selectSession(sessionId);
    goalStore.selectedGoalId = goalId;
    queueMicrotask(() =>
      window.dispatchEvent(new CustomEvent('kory:goal-action', { detail: 'goal_open' })),
    );
  }

  $effect(() => {
    if (sessionStore.activeSessionId && sessionStore.activeSessionId !== currentSessionId) {
      currentSessionId = sessionStore.activeSessionId;
    }
  });

  $effect(() => {
    const path = projectStore.currentPath;
    void path;
    // The scripted preview controller owns its fixed session selection.
    if (isPublicPreview) return;
    untrack(() => {
      if (!path) return;
      const active = sessionStore.sessions.find((s) => s.id === sessionStore.activeSessionId);
      if (!active || !sameProjectPath(active.workingDirectory, path)) {
        const forProject = sessionStore.sessionsForProject(path);
        if (forProject.length > 0) {
          const latest = forProject.reduce((a, b) => (a.updatedAt >= b.updatedAt ? a : b));
          if (latest.id !== sessionStore.activeSessionId) sessionStore.activeSessionId = latest.id;
        }
      }
    });
  });

  async function handleCreateProjectSession(event: MouseEvent, workingDirectory: string) {
    event.stopPropagation();
    if (isPublicPreview) {
      toastStore.info(PUBLIC_PREVIEW_NOTICE);
      return;
    }
    if (isGuidedDemo) {
      toastStore.info(
        'Sample sessions are read-only in the demo. Run the app to create a workspace.',
      );
      return;
    }
    const targetPath = workingDirectory || projectStore.workspaceRoot || '';
    if (!targetPath) return;
    if (isNewChatBlockedForFolder(targetPath) || creatingProjectPath === targetPath) return;
    creatingProjectPath = targetPath;
    try {
      const id = await sessionStore.createSession({
        workingDirectory: targetPath,
      });
      if (id) window.dispatchEvent(new CustomEvent('kory:focus-input'));
    } finally {
      if (creatingProjectPath === targetPath) creatingProjectPath = null;
    }
  }

  async function loadHistory(id: string) {
    const messages = await sessionStore.fetchMessages(id);
    wsStore.loadSessionMessages(id, messages);
  }

  async function selectSession(id: string) {
    if (isPublicPreview) {
      const { selectPreviewSession } = await import('$lib/public-preview.svelte');
      await selectPreviewSession(id);
      return;
    }
    deviceStore.closeChat();
    collaborationStore.closeJoinedSession();
    if (sessionStore.activeSessionId === id) return;
    sessionStore.activeSessionId = id;
    // Note: loadHistory is now handled globally in +page.svelte based on activeSessionId changes
  }

  function startRename(id: string, currentTitle: string) {
    if (isGuidedDemo) return;
    editingId = id;
    editTitle = currentTitle;
  }

  function saveRename(id: string) {
    if (editTitle.trim()) {
      sessionStore.renameSession(id, editTitle.trim());
      editError = false;
    } else {
      editError = true;
      return;
    }
    editingId = '';
  }

  function cancelRename() {
    editingId = '';
    editTitle = '';
    editError = false;
  }

  function confirmDelete(e: MouseEvent, id: string) {
    e.stopPropagation();
    if (isPublicPreview) {
      toastStore.info('The example chat is protected in the public preview.');
      return;
    }
    if (isGuidedDemo) {
      toastStore.info('Sample sessions are protected in the demo.');
      return;
    }
    // Deleting a row that's mid-rename must not leave the editor open.
    if (editingId === id) cancelRename();

    // Shift-click is the power-user escape hatch: an explicit modifier is a
    // deliberate "delete this now", so it skips the warning entirely.
    if (e.shiftKey) {
      sessionStore.deleteSession(id);
      return;
    }

    // ONE confirmation model for every lifecycle action: the same warning
    // screen, verb-swapped, that explains the session's agent tree is stopped.
    //
    // Deleting has no recovery path in the app, so the plain click always
    // asks: there is no "Don't show again" opt-out for it (see the dialog
    // below). A single stray click used to erase a whole transcript, which is
    // not a trade a chat list should make.
    openLifecycleWarning('delete', id);
  }

  /** Pin or unpin a chat, offering an Undo that restores the previous state. */
  function toggleChatPin(id: string) {
    const wasPinned = chatSidebarPrefs.isPinned(id);
    chatSidebarPrefs.togglePin(id);
    toastStore.success(wasPinned ? 'Chat unpinned' : 'Chat pinned', {
      duration: 6000,
      action: () => {
        chatSidebarPrefs.setPinned(id, wasPinned);
      },
      actionLabel: 'Undo',
    });
  }

  async function handleArchive(e: MouseEvent, id: string) {
    e.stopPropagation();
    if (isPublicPreview) {
      toastStore.info('The example chat is protected in the public preview.');
      return;
    }
    if (isGuidedDemo) {
      toastStore.info('Sample sessions are protected in the demo.');
      return;
    }
    if (archivingId) return;
    if (editingId === id) cancelRename();

    if (isSessionActionWarningSuppressed('archive')) {
      await performArchive(id);
      return;
    }

    openLifecycleWarning('archive', id);
  }

  function openLifecycleWarning(action: SessionLifecycleAction, id: string) {
    // Each warning starts unsuppressed: "Don't show again" is a fresh decision
    // every time the screen is shown.
    suppressLifecycleWarning = false;
    pendingLifecycle = { action, id };
  }

  async function performArchive(id: string) {
    archivingId = id;
    try {
      await sessionStore.archiveSession(id);
    } finally {
      archivingId = '';
    }
  }

  async function handleConfirmLifecycle() {
    const pending = pendingLifecycle;
    const suppress = suppressLifecycleWarning;
    pendingLifecycle = null;
    suppressLifecycleWarning = false;
    if (!pending) return;

    // Only a confirmed warning counts as accepting it. Cancelling out must not
    // suppress the screen for next time.
    // Only archiving is reversible enough to stop asking about it.
    if (suppress && pending.action === 'archive') {
      suppressSessionActionWarning(pending.action);
    }

    if (pending.action === 'archive') await performArchive(pending.id);
    else sessionStore.deleteSession(pending.id);
  }

  function handleCancelLifecycle() {
    pendingLifecycle = null;
    suppressLifecycleWarning = false;
  }


</script>

<div class="h-full flex flex-col" style="background: var(--color-surface-1);">
  <SidebarToolbar {recentProjects} {onAction} />

  <!-- overflow-x-hidden is load-bearing: with only overflow-y-auto the browser
       computes overflow-x to auto as well, so the tree becomes a horizontal
       scroll container. The hover overlays below overflow its right edge even
       at opacity 0, which leaves a scroll range, and any scroll offset shears
       the leading glyphs of every row off the left edge of the window, where
       the overflow:hidden ancestors make them unreachable. -->
  <div
    class="session-tree flex-1 overflow-x-hidden overflow-y-auto px-2 pb-3 pt-2"
    bind:this={treeScrollContainer}
  >

  {#snippet sessionRow(session: Session, projectPath?: string, lineage?: LineageRow<Session>)}
    <SessionChatRow
      {session}
      {projectPath}
      {lineage}
      {editingId}
      bind:editTitle
      bind:editError
      {unreadSessionIds}
      {draggedChat}
      {dragOverChat}
      {chatActionsMenu}
      {goalClock}
      {sessionBilling}
      {sessionBillingLoaded}
      {showSubscriptionApiEquivalent}
      {costPopover}
      {portalToBody}
      onSelect={selectSession}
      onStartRename={startRename}
      onSaveRename={saveRename}
      onCancelRename={cancelRename}
      onTogglePin={toggleChatPin}
      onToggleLineage={toggleLineage}
      onOpenGoal={openSessionGoal}
      onOpenActionsMenu={openChatActionsMenu}
      onActionsContextMenu={openChatActionsContextMenu}
      onActionsMenuKey={openChatActionsMenuFromKeyboard}
      onChatPointerDown={onChatPointerDown}
      onOpenBillingSettings={openBillingSettings}
    />
  {/snippet}

    {#if showTeamSidebarShortcut}
      <button
        type="button"
        onclick={() => {
          window.dispatchEvent(new CustomEvent('open-team-settings'));
        }}
        class="mx-1 mb-2 flex items-center gap-3 rounded-xl border border-dashed px-3 py-2.5 text-left transition-colors hover:bg-[var(--color-surface-2)]"
        style="width:calc(100% - 0.5rem);border-color:var(--color-border);color:var(--color-text-secondary)"
        ><span
          class="flex h-[22px] w-[22px] items-center justify-center rounded-lg"
          style="background:var(--color-surface-3);color:var(--color-accent)"
          ><UserPlus size={12} /></span
        ><span class="text-xs font-medium">Join or host a team workspace</span></button
      >
    {/if}
    {#if collaborationStore.joinedSessions.length > 0}
      <div class="mb-3">
        <div class="flex items-center justify-between px-3 py-2">
          <span
            class="sidebar-section-label"
            style="color:var(--color-text-muted)">Team workspaces</span
          ><span
            class="rounded-full px-2 py-0.5 text-[11px]"
            style="background:var(--color-surface-3);color:var(--color-text-muted)"
            >{collaborationStore.joinedSessions.length}</span
          >
        </div>
        <JoinedTeamTree />
      </div>
      <div class="mx-3 mb-3 border-t" style="border-color:var(--color-border)"></div>
    {/if}
    <SidebarMachines {onAction}>
      {#snippet children(multiple)}
        {#if pinnedChats.length > 0}
          <div class="mb-3">
            <div class="mb-1 flex items-center gap-2 px-2.5 py-1.5">
              <span
                class="sidebar-section-label"
                style="color: var(--color-text-muted);"
              >
                Pinned chats
              </span>
            </div>
            {#each pinnedChats as session (session.id)}
              {@render sessionRow(session)}
            {/each}
          </div>
        {/if}

        {#if !multiple}
          <div class="mb-1 flex items-center justify-between gap-2 px-2.5 py-1.5">
            <span
              class="sidebar-section-label"
              style="color: var(--color-text-muted);"
            >
              {projectStore.workspaceRoot ? 'Workspace' : 'Projects'}
            </span>
          </div>
        {/if}
        <SessionProjectTree
          {projectGroups}
          {collapsedLineageIds}
          {isWorkspaceExpanded}
          onToggleWorkspace={toggleWorkspace}
          bind:statusDetailProjectKey
          bind:projectIconContextMenu
          onOpenProjectIconContextMenu={openProjectIconContextMenu}
          onOpenProjectIconContextMenuKey={openProjectIconContextMenuFromKeyboard}
          onOpenWorkspaceIconContextMenu={openWorkspaceIconContextMenu}
          onOpenWorkspaceIconContextMenuKey={openWorkspaceIconContextMenuFromKeyboard}
          {statusPopover}
          {portalToBody}
          {isNewChatBlockedForFolder}
          onRequestWorkspaceNewChat={requestWorkspaceNewChat}
          {onAction}
          {draggedProjectPath}
          {dragOverProject}
          {onProjectPointerDown}
          {draggedWorkspacePath}
          {dragOverWorkspace}
          {onWorkspacePointerDown}
          {sessionRow}
        />

        {#if sidebarSessions.length === 0 && (!multiple || !projectGroups.length)}
          <div
            class="flex flex-col items-center justify-center"
            style="padding-top: var(--space-8); padding-bottom: var(--space-8); color: var(--color-text-muted);"
          >
            <MessageSquare size={24} class="opacity-40" style="margin-bottom: var(--space-sm);" />
            <p class="text-xs">
              {sessionStore.searchQuery ? 'No matching sessions' : 'No sessions yet'}
            </p>
          </div>
        {/if}
      {/snippet}
    </SidebarMachines>
  </div>
</div>

<ConfirmDialog
  open={pendingLifecycle !== null}
  title={pendingLifecycle ? sessionLifecycleTitle(pendingLifecycle.action) : ''}
  message={pendingLifecycle ? sessionLifecycleWarning(pendingLifecycle.action) : ''}
  confirmLabel={pendingLifecycle
    ? sessionLifecycleConfirmLabel(pendingLifecycle.action)
    : 'Confirm'}
  cancelLabel="Cancel"
  variant={pendingLifecycle?.action === 'delete' ? 'danger' : 'warning'}
  showSuppressOption={pendingLifecycle?.action === 'archive'}
  suppressLabel="Don't show again"
  bind:suppressChecked={suppressLifecycleWarning}
  onConfirm={handleConfirmLifecycle}
  onCancel={handleCancelLifecycle}
/>

{#if statusDetailProject}
  <SessionStatusDetail project={statusDetailProject} onClose={() => (statusDetailProjectKey = null)} />
{/if}

{#if chatActionsMenu}
  <ChatActionsMenu
    id={chatActionsMenu.id}
    chatTitle={chatActionsMenu.chatTitle}
    x={chatActionsMenu.x}
    y={chatActionsMenu.y}
    unread={chatActionsMenu.unread}
    archiveShortcutLabel={shortcutStore.label('archive_session')}
    archiving={archivingId === chatActionsMenu.sessionId}
    returnFocus={chatActionsMenu.returnFocus}
    onaction={handleChatAction}
    onclose={() => (chatActionsMenu = null)}
  />
{/if}

{#if projectIconContextMenu}
  <ProjectIconContextMenu
    id={projectIconContextMenu.id}
    projectName={projectIconContextMenu.projectName}
    projectPath={projectIconContextMenu.projectPath}
    x={projectIconContextMenu.x}
    y={projectIconContextMenu.y}
    returnFocus={projectIconContextMenu.returnFocus}
    pinned={projectSidebarPrefs.isPinned(projectIconContextMenu.projectPath)}
    canRemove={!projectStore.workspaceRoot}
    newChatDisabled={isNewChatBlockedForFolder(projectIconContextMenu.projectPath)}
    onaction={handleProjectIconContextAction}
    onclose={closeProjectIconContextMenu}
  />
{/if}

{#if confirmDeleteChats}
  <ConfirmDialog
    open={confirmDeleteChats}
    title="Delete chats"
    message={`Permanently delete all ${deleteChatsCount} chat${deleteChatsCount === 1 ? '' : 's'} in "${deleteChatsProjectName}"? This cannot be undone.`}
    confirmLabel="Delete permanently"
    cancelLabel="Cancel"
    variant="danger"
    onConfirm={() => void deleteProjectChats(deleteChatsProjectPath)}
    onCancel={() => {
      confirmDeleteChats = false;
      deleteChatsProjectPath = '';
      deleteChatsProjectName = '';
      deleteChatsCount = 0;
    }}
  />
{/if}

{#if workspaceIconContextMenu}
  <WorkspaceIconContextMenu
    id={workspaceIconContextMenu.id}
    workspaceName={workspaceIconContextMenu.workspaceName}
    workspacePath={workspaceIconContextMenu.workspacePath}
    x={workspaceIconContextMenu.x}
    y={workspaceIconContextMenu.y}
    expanded={workspaceIconContextMenu.expanded}
    returnFocus={workspaceIconContextMenu.returnFocus}
    onaction={handleWorkspaceIconContextAction}
    onclose={closeWorkspaceIconContextMenu}
  />
{/if}

<style>
  .session-tree {
    position: relative;
    z-index: 0;
    isolation: isolate;
    contain: paint;
  }

  /* Section headings read as quiet sentence-case labels, not tiny shouted caps. */
  :global(.sidebar-section-label) {
    color: var(--color-text-muted);
    font-size: var(--text-xs);
    font-weight: var(--font-medium);
    letter-spacing: 0;
  }

</style>
