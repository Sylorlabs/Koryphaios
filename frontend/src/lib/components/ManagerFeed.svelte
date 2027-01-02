<script lang="ts">
  import DesktopBackdrop from './DesktopBackdrop.svelte';
  import { desktopCustomization } from '$lib/stores/desktop-customization.svelte';
  import { wsStore } from '$lib/stores/websocket.svelte';
  import { sessionStore } from '$lib/stores/sessions.svelte';
  import { feedStore } from '$lib/stores/feed.svelte';
  import { toastStore } from '$lib/stores/toast.svelte';
  import { onMount, untrack } from 'svelte';
  import { fade } from 'svelte/transition';
  import { projectStore } from '$lib/stores/project.svelte';
  import { formatModelDisplayName } from '$lib/utils/model-picker-options';
  import ArrowDown from 'lucide-svelte/icons/arrow-down';
  import Paintbrush from 'lucide-svelte/icons/paintbrush';
  import Bug from 'lucide-svelte/icons/bug';
  import Zap from 'lucide-svelte/icons/zap';
  import GitBranch from 'lucide-svelte/icons/git-branch';
  import Pencil from 'lucide-svelte/icons/pencil';
  import Check from 'lucide-svelte/icons/check';
  import X from 'lucide-svelte/icons/x';
  import LoaderCircle from 'lucide-svelte/icons/loader-circle';
  import Bot from 'lucide-svelte/icons/bot';
  import Terminal from 'lucide-svelte/icons/terminal';
  import Layers from 'lucide-svelte/icons/layers';
  import Sparkles from 'lucide-svelte/icons/sparkles';
  import WelcomeCardIcon from './WelcomeCardIcon.svelte';
  import WelcomeBackground from './WelcomeBackground.svelte';
  import CliChatImportPanel from './CliChatImportPanel.svelte';
  import Download from 'lucide-svelte/icons/download';
  import { cliChatImportStore } from '$lib/stores/cli-chat-import.svelte';
  import {
    NO_IMPORTABLE_CHATS,
    dismissImportHint,
    summarizeImportable,
    importHintText,
    isImportHintDismissed,
    shouldShowImportHint,
    type ImportableSummary,
  } from '$lib/utils/cli-chat-import-hint';
  import FeedEntry from './FeedEntry.svelte';
  import { forkAnchorsForFailedRows, rowIdForMessage } from '$lib/utils/fork-anchors';
  import { messageFocusStore } from '$lib/stores/message-focus.svelte';
  import CompareResultsCard from './CompareResultsCard.svelte';
  import WorkedSummaryBar from './WorkedSummaryBar.svelte';
  import ResponseCheckpointRail from './ResponseCheckpointRail.svelte';
  import { compareCardsByAnchor } from '$lib/utils/compare-groups';
  import {
    buildTurnDisplayModel,
    type DisplayFeedItem,
    type ResponseCheckpoint,
  } from '$lib/utils/turn-presentation';
  import VirtualList from './VirtualList.svelte';
  import ChatLoading from './ChatLoading.svelte';
  import type { FeedEntryLocal } from '$lib/types';
  import { createAutoScroll } from '$lib/utils/autoscroll.svelte';
  import { estimateFeedHeight as estimateRowHeight } from '$lib/utils/estimate-row-height';
  import { welcomePreferencesStore } from '$lib/stores/welcome-preferences.svelte';
  import {
    feedChromeColors,
    type WelcomeTextColor,
  } from '$lib/utils/welcome-background-contrast';

  let virtualList = $state<VirtualList<DisplayFeedItem>>();
  let expandedGroups = $state<Set<string>>(new Set());
  let expandedWorkedTurns = $state<Set<string>>(new Set());
  let activeCheckpointId = $state('');
  let editingSuggestionId = $state<string | null>(null);
  let editingSuggestionText = $state('');
  let welcomeTextColor = $state<WelcomeTextColor | undefined>();
  const feedChrome = $derived(feedChromeColors(welcomeTextColor));

  interface Props {
    onUseSuggestion?: (prompt: string) => void;
    /** No project or chat exists yet, so the start window owns the whole middle. */
    centered?: boolean;
    /** Cards pinned under the transcript, drawn over the chat background. */
    footer?: import('svelte').Snippet;
  }

  let { onUseSuggestion, centered = false, footer }: Props = $props();

  // First-run import hint: one line on the empty start view when CLI chats on
  // disk are not in Koryphaios yet. Its panel is the existing import panel.
  let importSummary = $state<ImportableSummary>(NO_IMPORTABLE_CHATS);
  let importDismissed = $state(isImportHintDismissed());
  let importPanelOpen = $state(false);
  const showImportHint = $derived(shouldShowImportHint(importSummary, importDismissed));

  async function refreshImportHint() {
    await cliChatImportStore.prefetch();
    importSummary =
      cliChatImportStore.loadedAt === null
        ? NO_IMPORTABLE_CHATS
        : summarizeImportable({ data: { projects: cliChatImportStore.projects } });
  }

  function dismissImport() {
    importDismissed = true;
    importPanelOpen = false;
    dismissImportHint();
  }

  onMount(() => {
    if (!importDismissed) void refreshImportHint();
  });

  type DashboardSuggestion = {
    id: string;
    label: string;
    icon: typeof Zap;
    iconName: 'sparkles' | 'paintbrush' | 'git-branch' | 'bug' | 'zap' | 'bot' | 'terminal' | 'layers';
    prompt: string;
    provider?: string;
    model?: string;
    reasoning?: string;
    permission?: string;
    skills?: string[];
    iconSource?: string;
  };

  const defaultSuggestions: DashboardSuggestion[] = [
    {
      id: 'map-codebase',
      label: 'Map the codebase',
      icon: Zap,
      iconName: 'zap',
      prompt:
        'Inspect this project and summarize the architecture, key entry points, and the highest-leverage next steps.',
    },
    {
      id: 'critique-ui',
      label: 'Critique the UI',
      icon: Paintbrush,
      iconName: 'paintbrush',
      prompt:
        'Critique the current UI in this project, identify the weakest hierarchy and spacing choices, and recommend the most important visual fixes.',
    },
    {
      id: 'review-changes',
      label: 'Review recent changes',
      icon: GitBranch,
      iconName: 'git-branch',
      prompt:
        'Review the current uncommitted changes in this project and identify the most likely bugs, regressions, or missing tests.',
    },
    {
      id: 'debug-regression',
      label: 'Debug a regression',
      icon: Bug,
      iconName: 'bug',
      prompt:
        'Help me trace a bug in this project. Start by asking for the failing behavior or error, then narrow the likely root cause.',
    },
  ];

  const workspaceSuggestions: DashboardSuggestion[] = [
    {
      id: 'map-workspace',
      label: 'Map the workspace',
      icon: Zap,
      iconName: 'zap',
      prompt:
        'Inspect this workspace and summarize the projects, key entry points, and the highest-leverage next steps.',
    },
    {
      id: 'review-workspace',
      label: 'Review workspace changes',
      icon: GitBranch,
      iconName: 'git-branch',
      prompt:
        'Review the current uncommitted changes across all projects in this workspace and identify the most likely bugs, regressions, or missing tests.',
    },
    {
      id: 'manage-projects',
      label: 'Manage projects',
      icon: Paintbrush,
      iconName: 'paintbrush',
      prompt:
        'Help me manage the projects in this workspace. Add, remove, or organize them, and recommend the most important setup fixes.',
    },
    {
      id: 'debug-workspace',
      label: 'Debug across workspace',
      icon: Bug,
      iconName: 'bug',
      prompt:
        'Help me trace a bug across this workspace. Start by asking for the failing behavior or error, then narrow the likely root cause.',
    },
  ];

  let isWorkspaceReady = $derived(
    !!projectStore.revision || !!projectStore.workspaceRoot || !!projectStore.currentPath,
  );
  let isWorkspace = $derived(
    isWorkspaceReady && !!projectStore.workspaceRoot && !projectStore.currentPath,
  );
  let suggestions = $state<DashboardSuggestion[]>(defaultSuggestions);
  const iconMap = { zap: Zap, paintbrush: Paintbrush, 'git-branch': GitBranch, bug: Bug, sparkles: Sparkles, bot: Bot, terminal: Terminal, layers: Layers } as const;

  $effect(() => {
    const source = isWorkspace ? workspaceSuggestions : defaultSuggestions;
    const savedPrompts = welcomePreferencesStore.preferences.suggestionPrompts;
    const cards = welcomePreferencesStore.preferences.suggestionCards;
    const custom = Object.entries(cards)
      .filter(([id, card]) => !source.some((suggestion) => suggestion.id === id) && card.enabled)
      .map(([id, card]) => ({
         id, label: card.label, icon: iconMap[card.icon] ?? Sparkles, iconName: card.icon,
         prompt: card.prompt, provider: card.provider, model: card.model, iconSource: card.iconSource,
        reasoning: card.reasoning, permission: card.permission, skills: card.skills,
      }));
    suggestions = [...source.filter((suggestion) => isWorkspace || suggestion.id in cards), ...custom]
      .map((suggestion) => {
        const card = cards[suggestion.id];
        return {
          ...suggestion,
           ...(card ? { label: card.label, icon: iconMap[card.icon] ?? suggestion.icon, iconName: card.icon, iconSource: card.iconSource, provider: card.provider, model: card.model, reasoning: card.reasoning, permission: card.permission, skills: card.skills } : {}),
          prompt: savedPrompts[suggestion.id] ?? card?.prompt ?? suggestion.prompt,
        };
      })
      .filter((suggestion) => cards[suggestion.id]?.enabled !== false);
  });

  let filteredFeed = $derived(wsStore.groupedFeed);
  let turnDisplay = $derived(buildTurnDisplayModel(filteredFeed, expandedWorkedTurns));
  let displayItems = $derived(turnDisplay.items);
  let responseCheckpoints = $derived(turnDisplay.checkpoints);
  const forkAnchors = $derived(forkAnchorsForFailedRows(filteredFeed));

  // A fork's "Forked from" link asks this chat to show one message. Scroll to it
  // once its row is loaded; rows are matched by message id only.
  $effect(() => {
    const request = messageFocusStore.pendingFor(sessionStore.activeSessionId);
    if (!request || wsStore.isLoadingSession || !virtualList) return;
    const rowId = rowIdForMessage(filteredFeed, request.messageId);
    if (!rowId) return;
    const hiddenTurnKey = turnDisplay.hiddenRowToTurnKey.get(rowId);
    if (hiddenTurnKey && !expandedWorkedTurns.has(hiddenTurnKey)) {
      const next = new Set(expandedWorkedTurns);
      next.add(hiddenTurnKey);
      expandedWorkedTurns = next;
    }
    messageFocusStore.complete(request);
    const list = virtualList;
    // Stop following the newest row, or the next delta would scroll away.
    autoScrollCtl.setFollow(false);
    requestAnimationFrame(() => list.scrollToItem(rowId));
  });
  // Finished compare groups render one card after the row that finished them.
  // If that row is collapsed inside a "Worked for" summary, anchor the card on
  // the summary row so the comparison remains immediately visible.
  let compareCards = $derived(compareCardsByAnchor(filteredFeed));
  let effectiveCompareCards = $derived.by(() => {
    if (compareCards.size === 0 || turnDisplay.hiddenRowToSummaryId.size === 0) {
      return compareCards;
    }
    const remapped = new Map(compareCards);
    for (const [anchorId, groups] of compareCards) {
      const summaryId = turnDisplay.hiddenRowToSummaryId.get(anchorId);
      if (!summaryId) continue;
      remapped.delete(anchorId);
      const existing = remapped.get(summaryId) ?? [];
      remapped.set(summaryId, [...existing, ...groups]);
    }
    return remapped;
  });
  let isManagerStreaming = $derived(
    wsStore.managerStatus === 'streaming' || wsStore.managerStatus === 'thinking',
  );

  // -- Autoscroll ----------------------------------------------------------
  // Welcome suggestions are a document that starts at the top, not a transcript
  // to pin to its latest entry. Only attach autoscroll to actual messages.
  let scrollEl = $derived<HTMLDivElement | undefined>(
    filteredFeed.length === 0 ? undefined : virtualList?.getScrollElement(),
  );
  // VirtualList owns the transcript's measured scroll extent and bottom pin.
  // Do not also watch every DOM mutation here: markdown streaming can produce
  // dozens of character mutations per second, and a second pinning loop made
  // the browser continually reconcile two different scroll heights.
  // Pixels from the bottom that still count as "reading the latest message".
  const FOLLOW_THRESHOLD = 100;
  const autoScrollCtl = createAutoScroll(() => scrollEl, {
    threshold: FOLLOW_THRESHOLD,
    observeMutations: false,
  });

  // Attach the scroll/observer listeners whenever the container element
  // changes (e.g. empty-state ↔ VirtualList). We do this in an effect
  // that reads `scrollEl` and explicitly calls `attach()`. The `attach`
  // call is not tracked, so it cannot cause an update loop.
  $effect(() => {
    void scrollEl;
    if (scrollEl) untrack(() => autoScrollCtl.attach());
    else if (typeof autoScrollCtl.destroy === 'function')
      untrack(() => autoScrollCtl.destroy());
  });

  // `follow` lives in one controller for the life of the feed, but it describes
  // one transcript at a time. Carrying a parked position into the next chat
  // makes its first paint draw the top of the transcript; the restore callback
  // then flips follow back on and the bottom pin walks the whole chat down.
  // Start every session bottom-anchored. A reader who was genuinely parked is
  // restored by onRestoreState as soon as the list lands.
  let landedSessionId = $state('');
  $effect(() => {
    const id = sessionStore.activeSessionId;
    if (!id) return;
    untrack(() => {
      landedSessionId = '';
      expandedWorkedTurns = new Set();
      activeCheckpointId = '';
      // Opening a chat is not following a live agent. The list owns the initial
      // position; autoscroll must not write scrollTop until it has landed.
      autoScrollCtl.setSuspended(true);
      autoScrollCtl.setFollow(true);
    });
  });

  // Rows mount from estimates and are measured over the next few frames. Keep
  // an opaque surface over the list until the landing has stopped moving, so
  // the reader sees a spinner and then the finished chat at the bottom — never
  // the rows converging underneath it.
  let showLoadingSurface = $derived(
    wsStore.isLoadingSession ||
      (filteredFeed.length > 0 && landedSessionId !== sessionStore.activeSessionId),
  );

  function handleTranscriptLanded() {
    landedSessionId = untrack(() => sessionStore.activeSessionId);
    // The transcript is placed. From here autoscroll may follow the agent.
    autoScrollCtl.setSuspended(false);
  }

  // Rows that render as live this tick. Answer text keeps streaming into the
  // row its turn opened even when tool cards were added after it, so the
  // streaming treatment follows the text row, not just the last row.
  let streamingRowIndexes = $derived.by(() => {
    const indexes = new Set<number>();
    if (!isManagerStreaming) return indexes;
    if (filteredFeed.length > 0) indexes.add(filteredFeed.length - 1);
    const lastContent = filteredFeed.findLastIndex((entry) => entry.type === 'content');
    if (lastContent >= 0) indexes.add(lastContent);
    return indexes;
  });

  // Per-token streaming signal: tracks the text length of the streaming rows
  // so we can keep the view pinned during fast streaming.
  let streamingTextSig = $derived.by(() => {
    let length = 0;
    for (const index of streamingRowIndexes) {
      length += filteredFeed[index]?.text?.length ?? 0;
    }
    return length;
  });

  // Pin on per-token text growth (no counter increment).
  $effect(() => {
    void streamingTextSig;
    if (filteredFeed.length > 0) autoScrollCtl.requestPin();
  });

  // Bump the "N new messages" counter only when a *new entry* is added
  // to the feed (not on per-token updates of an existing entry).
  $effect(() => {
    void filteredFeed.length;
    if (filteredFeed.length > 0) autoScrollCtl.notifyNewEntry();
  });

  // Sending a message is the reader's own action, and a chat that was working
  // when they sent should not strand them mid-transcript. Trust the
  // autoscroll controller's tracked follow state (kept honest by reader
  // gestures) rather than a distance-from-bottom sample taken while the
  // transcript is still converging; a streaming row can add well over the
  // threshold in a single frame, which used to release follow on send.
  // A reader who had deliberately parked stays parked; a reader who was
  // following is re-pinned the moment their turn lands.
  $effect(() => {
    void feedStore.userSendRevision;
    if (filteredFeed.length === 0) return;
    if (autoScrollCtl.follow) autoScrollCtl.jumpToBottom('instant');
  });

  function estimateDisplayItemHeight(item: DisplayFeedItem): number {
    if (item.kind === 'worked_summary') return 36;
    return estimateRowHeight(item.entry);
  }

  function toggleWorkedTurn(turnKey: string) {
    const next = new Set(expandedWorkedTurns);
    if (next.has(turnKey)) next.delete(turnKey);
    else next.add(turnKey);
    expandedWorkedTurns = next;
  }

  function updateActiveCheckpoint() {
    if (responseCheckpoints.length === 0) {
      activeCheckpointId = '';
      return;
    }
    if (autoScrollCtl.follow || !scrollEl || !virtualList) {
      activeCheckpointId = responseCheckpoints[responseCheckpoints.length - 1].id;
      return;
    }
    const probeY = scrollEl.scrollTop + scrollEl.clientHeight * 0.35;
    let current = responseCheckpoints[0].id;
    for (const checkpoint of responseCheckpoints) {
      const top = virtualList.getItemTop(checkpoint.rowId);
      if (top !== undefined && top <= probeY) {
        current = checkpoint.id;
      }
    }
    activeCheckpointId = current;
  }

  $effect(() => {
    void responseCheckpoints;
    void autoScrollCtl.follow;
    untrack(() => updateActiveCheckpoint());
  });

  function jumpToCheckpoint(checkpoint: ResponseCheckpoint) {
    activeCheckpointId = checkpoint.id;
    autoScrollCtl.setFollow(false);
    virtualList?.scrollToItem(checkpoint.rowId);
  }

  function toggleGroup(id: string) {
    if (expandedGroups.has(id)) {
      expandedGroups.delete(id);
    } else {
      expandedGroups.add(id);
    }
    expandedGroups = new Set(expandedGroups);
  }

  // Row selection removed — per-entry visibility controls (hide-from-agent /
  // hide-from-me / delete) replaced the select-then-bulk-delete flow.
  function handleEntryClick(_entry: FeedEntryLocal, _e: MouseEvent) {}

  async function deleteSingle(entry: FeedEntryLocal, messageId?: string) {
    try {
      await feedStore.deleteEntry(entry, messageId);
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Message deletion failed.';
      toastStore.error(detail);
    }
  }

  function runSuggestion(prompt: string) {
    onUseSuggestion?.(prompt);
  }

  function runConfiguredSuggestion(suggestion: DashboardSuggestion) {
    const skillHint = suggestion.skills?.length ? `\n\nUse these skills for this task: ${suggestion.skills.join(', ')}.` : '';
    window.dispatchEvent(new CustomEvent('kory:home-preset', {
      detail: { provider: suggestion.provider, model: suggestion.model, reasoning: suggestion.reasoning, permission: suggestion.permission, skills: suggestion.skills ?? [] },
    }));
    runSuggestion(`${suggestion.prompt}${skillHint}`);
  }

  function startEditingSuggestion(suggestion: DashboardSuggestion) {
    editingSuggestionId = suggestion.id;
    editingSuggestionText = suggestion.prompt;
  }

  function cancelEditingSuggestion() {
    editingSuggestionId = null;
    editingSuggestionText = '';
  }

  function saveSuggestionEdit(id: string) {
    const nextText = editingSuggestionText.trim();
    if (!nextText) return;
    welcomePreferencesStore.updateSuggestion(id, nextText);
    suggestions = suggestions.map((suggestion) =>
      suggestion.id === id ? { ...suggestion, prompt: nextText } : suggestion,
    );
    editingSuggestionId = null;
    editingSuggestionText = '';
  }
  const home = $derived(desktopCustomization.current.home);
  const showSuggestions = $derived(
    home?.suggestions ?? welcomePreferencesStore.preferences.enabled.suggestions,
  );
  const title = $derived(
    home?.title ?? (showSuggestions ? welcomePreferencesStore.preferences.homeTitle : undefined),
  );
  const subtitle = $derived(
    home?.subtitle ?? (showSuggestions ? welcomePreferencesStore.preferences.homeSubtitle : undefined),
  );
</script>

<div class="relative flex flex-col flex-1 min-h-0 overflow-hidden">
  <!-- Keep the selected home background mounted while the chat is active,
    too. Starting a prompt changes the feed, not the user's appearance choice.
    It spans the footer cards so they sit on the chat, not on a separate strip. -->
  <div class="welcome-background-layer" aria-hidden="true">
    <WelcomeBackground
      background={welcomePreferencesStore.preferences.background}
      baseSurface="surface-0"
      onTextColor={(color) => (welcomeTextColor = color)}
    />
    {#if desktopCustomization.current.background}
      <DesktopBackdrop background={desktopCustomization.current.background} />
    {/if}
  </div>
  <div
    class="relative flex-1 min-h-0 overflow-hidden"
    style:--feed-chrome-fg={feedChrome.fg}
    style:--feed-chrome-fg-hover={feedChrome.fgHover}
    style:--feed-chrome-hover-bg={feedChrome.hoverBg}
  >
    {#if wsStore.isLoadingSession}
      <ChatLoading transparent={!!welcomePreferencesStore.preferences.background?.source} />
    {:else if !isWorkspaceReady && filteredFeed.length === 0}
      <div class="absolute inset-0 flex items-center justify-center p-6">
        <div
          class="flex items-center gap-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-2)] px-4 py-3 text-sm text-[var(--color-text-secondary)] shadow-lg"
        >
          <LoaderCircle size={18} class="animate-spin text-[var(--color-accent)]" />
          <span>Loading workspace…</span>
        </div>
      </div>
    {:else if filteredFeed.length === 0}
      <div
        class="absolute inset-0 overflow-y-auto p-4 feed-scroll"
        class:items-center={centered}
        class:justify-center={centered}
        class:flex={centered}
      >
        {#if showImportHint}
          <div class="relative mx-auto mb-4 max-w-3xl px-2 sm:px-4">
            <div
              class="flex items-center gap-3 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-1)] px-3 py-2 text-sm text-[var(--color-text-secondary)]"
            >
              <Download size={14} class="shrink-0 text-[var(--color-accent)]" />
              <span class="min-w-0 flex-1 truncate">{importHintText(importSummary)}</span>
              <button
                type="button"
                class="shrink-0 rounded-md px-2 py-1 text-xs font-medium text-[var(--color-accent)] hover:bg-[var(--color-surface-3)]"
                aria-expanded={importPanelOpen}
                onclick={() => (importPanelOpen = !importPanelOpen)}
              >
                {importPanelOpen ? 'Hide' : 'Review'}
              </button>
              <button
                type="button"
                class="shrink-0 rounded-md p-1 opacity-70 hover:bg-[var(--color-surface-3)] hover:opacity-100"
                aria-label="Dismiss import suggestion"
                onclick={dismissImport}
              >
                <X size={14} />
              </button>
            </div>
            {#if importPanelOpen}
              <!-- The panel is borderless; this wrapper only spaces and bounds it. -->
              <div class="mt-4 max-h-[60vh] overflow-y-auto px-1">
                <CliChatImportPanel onImportedChange={() => void refreshImportHint()} />
              </div>
            {/if}
          </div>
        {/if}

        {#if showSuggestions || title || subtitle}
          <div class="relative mx-auto max-w-3xl px-2 py-4 sm:px-4">
            <div class="animate-in fade-in slide-in-from-bottom-2 duration-300">
              <div class="min-w-0">
                {#if title}
                  <h2
                    class="mb-2 text-lg font-semibold leading-tight tracking-tight"
                    style:color={welcomeTextColor ?? 'var(--color-text-primary)'}
                  >
                    {title}
                  </h2>
                {/if}

                {#if subtitle}
                  <p
                    class="max-w-2xl text-sm leading-relaxed"
                    class:mb-8={showSuggestions}
                    style:color={welcomeTextColor ?? 'var(--color-text-secondary)'}
                  >
                    {subtitle}
                  </p>
                {/if}

                {#if showSuggestions}
                 <div class="grid w-full gap-3 sm:grid-cols-2">
                   {#each suggestions as suggestion (suggestion.id)}
                      <div
                        class="zen-suggestion-card group relative flex min-h-32 flex-col items-start rounded-lg border px-4 py-4 text-left transition-all duration-200"
                        style="background: var(--color-surface-1); border-color: var(--color-border);"
                        role="group"
                        aria-label={suggestion.label}
                        oncontextmenu={(e) => {
                          // Never yank a card away mid-edit: an unsaved edit
                          // would be lost with no undo.
                          if (editingSuggestionId === suggestion.id) return;
                          e.preventDefault();
                          welcomePreferencesStore.removeSuggestionCard(suggestion.id);
                        }}
                        title="Right-click to delete this preset"
                      >
                       {#if editingSuggestionId !== suggestion.id}
                         <button
                           type="button"
                           class="absolute inset-0 z-0 rounded-lg bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-accent)]/70"
                           aria-label={`Load ${suggestion.label} into composer`}
                           onclick={() => runConfiguredSuggestion(suggestion)}
                         ></button>
                      {/if}
                      <button
                           type="button"
                           class="absolute right-2 top-2 z-10 flex h-7 w-7 items-center justify-center rounded-md opacity-60 transition-all group-hover:opacity-100 group-focus-within:opacity-100 hover:bg-[var(--color-surface-3)] hover:text-[var(--color-accent)]"
                           style="color: var(--color-text-muted);"
                        onclick={(e) => {
                          e.stopPropagation();
                          startEditingSuggestion(suggestion);
                        }}
                        title="Edit suggestion"
                        aria-label={`Edit ${suggestion.label}`}
                      >
                        <Pencil size={14} />
                      </button>

                      <div
                        class="relative z-[1] w-full text-left {editingSuggestionId ===
                        suggestion.id
                          ? ''
                          : 'pointer-events-none'}"
                      >
                         <div class="mb-2 flex items-center gap-2 pr-8">
                           <span class="flex shrink-0 items-center text-[var(--color-accent)]">
                              <WelcomeCardIcon icon={suggestion.iconName} source={suggestion.iconSource} size={16} />
                           </span>
                           <span class="text-sm font-medium text-[var(--color-text-primary)]">
                             {suggestion.label}
                           </span>
                        </div>

                        {#if suggestion.provider || suggestion.model || suggestion.reasoning || suggestion.permission || suggestion.skills?.length}
                           <div class="relative z-[1] mb-2 flex flex-wrap gap-1.5 pr-8">
                            {#each [suggestion.provider, suggestion.model ? formatModelDisplayName(suggestion.model, { provider: suggestion.provider }) : undefined, suggestion.reasoning, suggestion.permission, ...(suggestion.skills ?? []).map((skill) => `skill · ${skill}`)] as chip (chip)}
                              {#if chip}<span class="rounded-full border px-2 py-0.5 text-[11px]" style="border-color: var(--color-border); color: var(--color-text-muted); background: color-mix(in srgb, var(--color-surface-3) 70%, transparent);">{chip}</span>{/if}
                            {/each}
                          </div>
                        {/if}

                        {#if editingSuggestionId === suggestion.id}
                          <textarea
                            bind:value={editingSuggestionText}
                            aria-label={`${suggestion.label} prompt`}
                            class="min-h-24 w-full rounded-md border px-3 py-2 text-xs leading-relaxed outline-none focus:ring-1 focus:ring-[var(--color-accent)]/30"
                            style="background: var(--color-surface-2); border-color: var(--color-border); color: var(--color-text-primary); resize: vertical;"
                            onclick={(e) => e.stopPropagation()}
                          ></textarea>
                        {:else}
                          <span
                             class="line-clamp-3 pr-8 text-xs leading-relaxed transition-colors group-hover:text-[var(--color-text-secondary)]"
                             style="color: var(--color-text-muted);">{suggestion.prompt}</span
                          >
                        {/if}
                      </div>

                      {#if editingSuggestionId === suggestion.id}
                        <div class="relative mt-2 flex items-center gap-2">
                          <button
                            type="button"
                            class="flex items-center gap-1.5 rounded-md bg-[var(--color-accent)]/10 px-3 py-1.5 text-[11px] font-medium text-[var(--color-accent)] transition-colors hover:bg-[var(--color-accent)]/20"
                            onclick={(e) => {
                              e.stopPropagation();
                              saveSuggestionEdit(suggestion.id);
                            }}
                          >
                            <Check size={12} />
                            Save prompt
                          </button>
                          <button
                            type="button"
                            class="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[11px] font-medium text-[var(--color-text-muted)] transition-colors hover:bg-[var(--color-surface-3)]"
                            onclick={(e) => {
                              e.stopPropagation();
                              cancelEditingSuggestion();
                            }}
                          >
                            <X size={12} />
                            Cancel
                          </button>
                        </div>
                      {/if}
                    </div>
                  {/each}
                </div>
                {/if}
              </div>
            </div>
          </div>
        {/if}
      </div>
    {:else}
      <div class="absolute inset-0">
        <VirtualList
          bind:this={virtualList}
          items={displayItems}
          estimateHeight={estimateDisplayItemHeight}
          follow={autoScrollCtl.follow}
          resetKey={sessionStore.activeSessionId}
          ready={!wsStore.isLoadingSession}
          onScroll={updateActiveCheckpoint}
          onScrollNearTop={() => {
            if (!wsStore.isLoadingSession) void feedStore.loadOlderSessionMessages(feedStore.sessionId);
          }}
          onLanded={handleTranscriptLanded}
          onRestoreState={(state) => autoScrollCtl.setFollow(state.follow)}
          class="h-full p-4 feed-scroll {responseCheckpoints.length > 0 ? 'pl-8' : ''}"
        >
          {#snippet row(item)}
            <!-- Rows share one centered reading column so prose never runs the
                 full width of a wide window; wide tables and code scroll inside. -->
            <div class="feed-reading-column pb-3">
              {#if item.kind === 'worked_summary'}
                <WorkedSummaryBar
                  row={item}
                  onToggle={() => toggleWorkedTurn(item.turnKey)}
                />
              {:else}
                <FeedEntry
                  entry={item.entry}
                  isSelected={false}
                  isExpanded={expandedGroups.has(item.entry.id)}
                  isStreaming={streamingRowIndexes.has(item.originalIndex)}
                  onSelect={(e) => handleEntryClick(item.entry, e)}
                  onToggleGroup={() => toggleGroup(item.entry.id)}
                  onDelete={(_event, target) => deleteSingle(item.entry, target?.messageId)}
                  forkAnchorMessageId={forkAnchors.get(item.entry.id)}
                />
              {/if}
              {#each effectiveCompareCards.get(item.id) ?? [] as group (group.groupId)}
                <CompareResultsCard {group} />
              {/each}
            </div>
          {/snippet}
        </VirtualList>

        {#if !showLoadingSurface && responseCheckpoints.length > 0}
          <ResponseCheckpointRail
            checkpoints={responseCheckpoints}
            {activeCheckpointId}
            onSelect={jumpToCheckpoint}
          />
        {/if}
      </div>
    {/if}

    <!-- The transcript is mounted but still measuring. Cover it completely so
         the first visible frame is the settled bottom of the chat. -->
    {#if !wsStore.isLoadingSession && showLoadingSurface && filteredFeed.length > 0}
      <ChatLoading cover />
    {/if}

    {#if !showLoadingSurface && filteredFeed.length > 0 && !autoScrollCtl.follow && autoScrollCtl.hasContentBelow}
      <div
        transition:fade={{ duration: 150 }}
        class="absolute bottom-4 left-1/2 z-10 -translate-x-1/2 pointer-events-none"
      >
        <button
          onclick={() => autoScrollCtl.jumpToBottom('instant')}
          class="pointer-events-auto flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium shadow-lg backdrop-blur-sm transition-transform hover:scale-105 active:scale-95"
          style="background: var(--color-surface-2); border-color: var(--color-border); color: var(--color-text-secondary); box-shadow: 0 4px 16px rgba(0,0,0,0.35);"
          aria-label="Scroll to bottom"
        >
          <ArrowDown size={12} />
          <span>
            {#if autoScrollCtl.unseenCount > 0}
              {autoScrollCtl.unseenCount} new {autoScrollCtl.unseenCount === 1
                ? 'message'
                : 'messages'}
            {:else}
              Jump to bottom
            {/if}
          </span>
        </button>
      </div>
    {/if}
  </div>
  <!-- /relative wrapper -->
  {#if footer}
    <div class="relative shrink-0 min-h-0 max-h-[85%] flex flex-col">{@render footer()}</div>
  {/if}
</div>

<!-- /outer -->

<style>
  .welcome-background-layer {
    position: absolute;
    z-index: 0;
    inset: 0;
    overflow: hidden;
    pointer-events: none;
  }

  /* Rendered Markdown typography lives in $lib/utils/chat-markdown.css. */
  .feed-scroll {
    overscroll-behavior: contain;
  }

  .feed-reading-column {
    width: 100%;
    /* Fluid transcript: the feed owns the workspace width, so the reading
       column fills it instead of clamping to a mobile-style centered strip.
       The scroll container's padding supplies the outer gutter. */
    max-width: none;
    margin-inline: auto;
  }

  .zen-suggestion-card:hover,
  .zen-suggestion-card:focus-within {
    border-color: color-mix(in srgb, var(--color-accent) 55%, var(--color-border)) !important;
    background: var(--color-surface-2) !important;
    box-shadow:
      0 8px 20px -14px rgba(0, 0, 0, 0.8),
      0 0 0 1px color-mix(in srgb, var(--color-accent) 18%, transparent);
    transform: translateY(-1px);
  }

  @media (prefers-reduced-motion: reduce) {
    .zen-suggestion-card {
      transition: none;
    }

    .zen-suggestion-card:hover,
    .zen-suggestion-card:focus-within {
      transform: none;
    }
  }
</style>
