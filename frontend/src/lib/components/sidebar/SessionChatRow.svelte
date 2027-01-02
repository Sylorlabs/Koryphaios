<script lang="ts">
  import { sessionStore } from '$lib/stores/sessions.svelte';
  import { wsStore } from '$lib/stores/websocket.svelte';
  import { runStateStore } from '$lib/stores/run-state.svelte';
  import { collaborationStore } from '$lib/stores/collaboration.svelte';
  import { feedStore } from '$lib/stores/feed.svelte';
  import { agentStore } from '$lib/stores/agents.svelte';
  import { chatSidebarPrefs } from '$lib/stores/project-sidebar-prefs.svelte';
  import { isGuidedDemo } from '$lib/demo-flags';
  import Check from 'lucide-svelte/icons/check';
  import X from 'lucide-svelte/icons/x';
  import MessageSquare from 'lucide-svelte/icons/message-square';
  import ShieldAlert from 'lucide-svelte/icons/shield-alert';
  import Target from 'lucide-svelte/icons/target';
  import GitFork from 'lucide-svelte/icons/git-fork';
  import Bot from 'lucide-svelte/icons/bot';
  import ChevronRight from 'lucide-svelte/icons/chevron-right';
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import MoreHorizontal from 'lucide-svelte/icons/more-horizontal';
  import Pin from 'lucide-svelte/icons/pin';
  import AnimatedStatusIcon from '../AnimatedStatusIcon.svelte';
  import ToolActivityIcon from '../ToolActivityIcon.svelte';
  import { lineageKind, type LineageRow } from '$lib/utils/session-lineage';
  import { goalProgress, type Session } from '@koryphaios/shared';
  import { formatGoalRuntime } from '$lib/utils/goal-actions';
  import { formatUsd, USD_UNKNOWN } from '$lib/utils/usd';
  import { formatModelDisplayName } from '$lib/utils/model-picker-options';
  import {
    billingApiEquivalentLabel,
    billingSummaryLabel,
    goalsForSession,
    isNamingSession,
    isSessionStopped,
    sessionCostLabel,
    statusLabel,
    type DropEdge,
  } from './sidebar-utils';
  import type { CostPopoverController } from './cost-popover.svelte';
  import type { SessionBillingSummary } from './types';

  interface Props {
    session: Session;
    projectPath?: string;
    lineage?: LineageRow<Session>;
    /** Rename state stays in the parent: the chat-actions menu also starts
     *  renames, so editing must outlive any single row. */
    editingId: string;
    editTitle: string;
    editError: boolean;
    unreadSessionIds: ReadonlySet<string>;
    draggedChat: { projectPath: string; sessionId: string } | null;
    dragOverChat: { sessionId: string; edge: DropEdge } | null;
    chatActionsMenu: { id: string; sessionId: string } | null;
    goalClock: number;
    sessionBilling: Record<string, SessionBillingSummary>;
    sessionBillingLoaded: boolean;
    showSubscriptionApiEquivalent: boolean;
    costPopover: CostPopoverController;
    portalToBody: (node: HTMLElement) => { destroy?: () => void } | void;
    onSelect: (id: string) => void;
    onStartRename: (id: string, title: string) => void;
    onSaveRename: (id: string) => void;
    onCancelRename: () => void;
    onTogglePin: (id: string) => void;
    onToggleLineage: (id: string) => void;
    onOpenGoal: (sessionId: string, goalId: string) => void;
    onOpenActionsMenu: (event: MouseEvent, session: Session) => void;
    onActionsContextMenu: (event: MouseEvent, session: Session) => void;
    onActionsMenuKey: (event: KeyboardEvent, session: Session) => void;
    onChatPointerDown?: (event: PointerEvent, projectPath: string, sessionId: string) => void;
    onOpenBillingSettings: () => void;
  }

  let {
    session,
    projectPath = undefined,
    lineage = undefined,
    editingId,
    editTitle = $bindable(''),
    editError = $bindable(false),
    unreadSessionIds,
    draggedChat,
    dragOverChat,
    chatActionsMenu,
    goalClock,
    sessionBilling,
    sessionBillingLoaded,
    showSubscriptionApiEquivalent,
    costPopover,
    portalToBody,
    onSelect,
    onStartRename,
    onSaveRename,
    onCancelRename,
    onTogglePin,
    onToggleLineage,
    onOpenGoal,
    onOpenActionsMenu,
    onActionsContextMenu,
    onActionsMenuKey,
    onChatPointerDown = undefined,
    onOpenBillingSettings,
  }: Props = $props();

  const managerStatus = $derived(wsStore.getManagerStatusForSession(session.id));
  // A chat the user stopped shows the plain chat glyph, never the done
  // checkmark — stopping is not completing.
  const indicatorStatus = $derived(
    isSessionStopped(session.id) ? 'idle' : managerStatus,
  );
  // Prefer the transcript's latest tool entry when loaded; otherwise fall back
  // to the manager's live in-flight tool so unopened background chats still
  // display the actual tool glyph instead of a generic status icon.
  const activeToolEntry = $derived.by(() => {
    if (indicatorStatus !== 'tool_calling') return undefined;
    const fromFeed = feedStore.latestToolEntryForSession(session.id);
    if (fromFeed) return fromFeed;
    const liveTool = agentStore.getAgentCurrentTool(session.id, 'kory-manager');
    if (!liveTool) return undefined;
    return {
      id: `sidebar-tool-${session.id}`,
      timestamp: 0,
      type: 'tool_call' as const,
      agentId: 'kory-manager',
      agentName: 'Kory',
      glowClass: '',
      text: '',
      metadata: { sessionId: session.id, toolCall: liveTool },
    };
  });
  const sessionGoals = $derived(goalsForSession(session.id));
  const primaryGoal = $derived(sessionGoals[0]);
  const needsApproval = $derived(
    wsStore.pendingPermissions.some(
      (permission) => permission.sessionId === session.id,
    ),
  );
</script>

<div
  class="session-item session-row group relative mx-0.5 flex min-h-12 items-center gap-2 rounded-lg border border-transparent px-1.5 py-1.5 transition-colors"
  class:lineage-child={(lineage?.depth ?? 0) > 0}
  style={lineage && lineage.depth > 0 ? `margin-left: ${lineage.depth * 14}px;` : undefined}
  data-lineage-depth={lineage?.depth ?? 0}
  data-session-id={session.id}
  data-project-path={projectPath}
  data-sidebar-drag-kind={projectPath !== undefined ? 'chat' : undefined}
  data-sidebar-drag-project={projectPath !== undefined ? projectPath : undefined}
  data-sidebar-drag-id={projectPath !== undefined ? session.id : undefined}
  onpointerdown={(event) => projectPath && onChatPointerDown?.(event, projectPath, session.id)}
  class:active-session={sessionStore.activeSessionId === session.id &&
    !collaborationStore.activeJoinedSession}
  class:has-unread={unreadSessionIds.has(session.id)}
  class:drag-over={dragOverChat?.sessionId === session.id}
  class:drag-before={dragOverChat?.sessionId === session.id && dragOverChat?.edge === 'before'}
  class:drag-after={dragOverChat?.sessionId === session.id && dragOverChat?.edge === 'after'}
  class:dragging={draggedChat?.sessionId === session.id}
  role="treeitem"
  tabindex="-1"
  aria-selected={sessionStore.activeSessionId === session.id &&
    !collaborationStore.activeJoinedSession}
  oncontextmenu={(event) => onActionsContextMenu(event, session)}
>
  {#if editingId === session.id}
    <div class="relative z-[2] flex min-w-0 flex-1 flex-col gap-0.5">
      <div class="flex items-center gap-1">
        <input
          type="text"
          class="input h-7 min-w-0 flex-1 text-xs {editError
            ? 'border-[var(--color-error)]'
            : ''}"
          bind:value={editTitle}
          maxlength={80}
          oninput={() => {
            if (editTitle.trim()) editError = false;
          }}
          onclick={(event) => event.stopPropagation()}
          ondblclick={(event) => event.stopPropagation()}
          onkeydown={(event) => {
            event.stopPropagation();
            if (event.key === 'Enter') onSaveRename(session.id);
            if (event.key === 'Escape') onCancelRename();
          }}
        />
        <button
          type="button"
          class="rounded p-1"
          style="color: var(--color-success);"
          onclick={(event) => {
            event.stopPropagation();
            onSaveRename(session.id);
          }}
          aria-label="Save rename"
        >
          <Check size={12} />
        </button>
        <button
          type="button"
          class="rounded p-1"
          style="color: var(--color-text-muted);"
          onclick={(event) => {
            event.stopPropagation();
            onCancelRename();
          }}
          aria-label="Cancel rename"
        >
          <X size={12} />
        </button>
      </div>
      <span
        class="px-0.5 text-[11px]"
        style="color: {editError
          ? 'var(--color-error)'
          : 'var(--color-text-muted)'};"
      >
        {editError ? 'Name cannot be empty' : `${editTitle.length}/80`}
      </span>
    </div>
  {:else}
    <button
      type="button"
      data-chat-open
      class="absolute inset-0 z-0 rounded-lg bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--color-accent)]/70"
      aria-label={sessionStore.activeSessionId === session.id &&
      !collaborationStore.activeJoinedSession
        ? isNamingSession(session)
          ? 'Naming new chat, currently open'
          : `Open session ${session.title}, currently open`
        : isNamingSession(session)
          ? 'Naming new chat'
          : `Open session ${session.title}`}
      aria-current={sessionStore.activeSessionId === session.id &&
      !collaborationStore.activeJoinedSession
        ? 'page'
        : undefined}
      onclick={() => onSelect(session.id)}
      oncontextmenu={(event) => onActionsContextMenu(event, session)}
      onkeydown={(event) => onActionsMenuKey(event, session)}
      ondblclick={() => !isGuidedDemo && onStartRename(session.id, session.title)}
    ></button>

    <div
      class="status-cell pointer-events-none relative z-[1] flex h-6 w-6 shrink-0 items-center justify-center rounded-md"
      class:is-running={indicatorStatus !== 'idle'}
      title={indicatorStatus !== 'idle'
        ? indicatorStatus === 'waiting' &&
          runStateStore.getWaitingReason(session.id)
          ? runStateStore.getWaitingReason(session.id)
          : statusLabel(indicatorStatus)
        : primaryGoal
          ? 'Assigned to an active goal'
          : 'Chat is idle'}
    >
      {#if activeToolEntry}
        <!-- Same glyph the transcript shows for this tool call -->
        <ToolActivityIcon entry={activeToolEntry} size={15} />
      {:else if indicatorStatus !== 'idle'}
        <AnimatedStatusIcon
          status={indicatorStatus}
          size={15}
          isManager={true}
          phase={sessionStore.activeSessionId === session.id
            ? wsStore.koryPhase
            : ''}
        />
      {:else if primaryGoal}
        <Target size={12} style="color: var(--color-accent);" />
      {:else}
        <MessageSquare size={12} style="color: var(--color-text-muted);" />
      {/if}
    </div>

    <div
      class="session-copy pointer-events-none relative z-[1] min-w-0 flex-1"
      class:has-unread={unreadSessionIds.has(session.id)}
    >
      <div class="flex min-w-0 items-center gap-1.5">
        {#if isNamingSession(session)}
          <span
            class="h-3 w-24 animate-pulse rounded bg-[var(--color-surface-3)]"
            role="status"
            aria-label="Naming chat"
          ></span>
        {:else}
          <span
            class="min-w-0 flex-1 truncate text-xs font-medium"
            class:session-title-unread={unreadSessionIds.has(session.id)}
            style="color: var(--color-text-primary);"
          >
            {session.title}
          </span>
        {/if}
        {#if lineageKind(session) === 'fork'}
          <span
            class="lineage-glyph shrink-0"
            title={session.forkMergedAt ? 'Fork (merged back)' : 'Fork of another chat'}
            data-testid="lineage-glyph-fork"
          >
            <GitFork size={10} aria-hidden="true" />
            <span class="sr-only">Fork</span>
          </span>
        {:else if lineageKind(session) === 'agent'}
          <span
            class="lineage-glyph shrink-0"
            title="Created by an agent"
            data-testid="lineage-glyph-agent"
          >
            <Bot size={10} aria-hidden="true" />
            <span class="sr-only">Created by an agent</span>
          </span>
        {/if}
        {#if lineage && lineage.childCount > 0}
          <button
            type="button"
            class="lineage-toggle pointer-events-auto relative z-20 inline-flex shrink-0 items-center gap-0.5 rounded px-1"
            aria-expanded={!lineage.collapsed}
            aria-label={`${lineage.collapsed ? 'Show' : 'Hide'} ${lineage.childCount} ${lineage.childCount === 1 ? 'chat' : 'chats'} branched from ${session.title}`}
            title={lineage.collapsed ? 'Show branched chats' : 'Hide branched chats'}
            onclick={(event) => {
              event.stopPropagation();
              onToggleLineage(session.id);
            }}
            ondblclick={(event) => event.stopPropagation()}
          >
            {#if lineage.collapsed}<ChevronRight size={10} aria-hidden="true" />{:else}<ChevronDown size={10} aria-hidden="true" />{/if}
            <span class="text-[10px] tabular-nums">{lineage.childCount}</span>
          </button>
        {/if}
        {#if needsApproval && sessionStore.activeSessionId !== session.id}
          <span
            class="approval-badge inline-flex shrink-0 items-center gap-1 rounded px-1 py-0.5 text-[11px] font-semibold"
            title="An agent in this chat is waiting for your approval"
          >
            <ShieldAlert size={9} />Approve
          </span>
        {/if}
      </div>
      {#if unreadSessionIds.has(session.id)}
        <span
          class="session-unread-dot"
          role="img"
          aria-label="New activity"
          title="Finished while you were away"
        ></span>
      {/if}
      <!-- Meta row packs price, message count and timestamp into a
           single tight left-aligned group so no width is wasted. -->
      <div
        class="mt-0.5 flex min-w-0 items-center gap-1.5 text-[11px]"
        style="color: var(--color-text-muted);"
      >
        {#if sessionCostLabel(sessionBilling, session)}
          <button
            type="button"
            class="pointer-events-auto relative z-20 shrink-0 rounded px-0.5 font-mono underline decoration-dotted underline-offset-2 hover:text-[var(--color-text-secondary)]"
            style="font-size: var(--text-xs); color: var(--color-text-muted);"
            onmouseenter={(event) =>
              costPopover.open(session.id, event.currentTarget as HTMLElement)}
            onmouseleave={costPopover.scheduleClose}
            onclick={(event) => {
              event.stopPropagation();
              onOpenBillingSettings();
            }}
            aria-label={`Billing detail for ${session.title}`}
          >
            {sessionCostLabel(sessionBilling, session)}
          </button>
          {#if costPopover.hoveredSessionId === session.id}
            <!-- Viewport-anchored because the sidebar is a scroll
             container, and portalled to <body> so it paints above
             every other surface instead of inside the row's
             stacking context. -->
            <button
              type="button"
              use:portalToBody
              class="cost-billing-popover fixed w-[23rem] max-w-[calc(100vw-24px)] cursor-pointer rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-1)] p-3 text-left shadow-2xl"
              onmouseenter={costPopover.keepOpen}
              onmouseleave={costPopover.scheduleClose}
              onclick={(event) => {
                event.stopPropagation();
                onOpenBillingSettings();
              }}
              style="left: {costPopover.anchor?.left ??
                0}px; top: {costPopover.anchor?.top ?? 0}px;"
            >
              {#if sessionBilling[session.id] === undefined}
                <div class="text-[11px] text-[var(--color-text-muted)]">
                  {sessionBillingLoaded
                    ? 'No tracked spend yet'
                    : 'Loading billing detail…'}
                </div>
              {:else}
                {@const detail = sessionBilling[session.id]}
                <div class="mb-2 border-b border-[var(--color-border)]/70 pb-2">
                  <div class="grid {showSubscriptionApiEquivalent ? 'grid-cols-[minmax(0,1fr)_5rem_5.5rem]' : 'grid-cols-[minmax(0,1fr)_5rem]'} items-baseline gap-2">
                    <div class="min-w-0">
                      <div
                        class="text-[11px] font-semibold text-[var(--color-text-primary)]"
                      >
                        Session spend
                      </div>
                      {#if detail?.pricingIncomplete}<div
                          class="text-[10px] text-[var(--color-warning)]"
                        >
                          Pricing incomplete
                        </div>{/if}
                    </div>
                    <div class="text-right">
                      <div class="text-[10px] font-medium text-[var(--color-text-muted)]">
                        Recorded
                      </div>
                      <div
                        class="font-mono text-[11px] font-bold tabular-nums text-[var(--color-text-primary)]"
                      >
                        {billingSummaryLabel(detail)}
                      </div>
                    </div>
                    {#if showSubscriptionApiEquivalent}
                      <div class="text-right">
                        <div class="text-[10px] font-medium text-[var(--color-text-muted)]">
                          API equiv.
                        </div>
                        <div
                          class="font-mono text-[11px] font-semibold tabular-nums text-[var(--color-accent)]"
                        >
                          {billingApiEquivalentLabel(detail)}
                        </div>
                      </div>
                    {/if}
                  </div>
                </div>
                <div class="space-y-2">
                  {#each detail?.providers ?? [] as provider (provider.name)}
                    <div>
                      <div
                        class="grid {showSubscriptionApiEquivalent ? 'grid-cols-[minmax(0,1fr)_5rem_5.5rem]' : 'grid-cols-[minmax(0,1fr)_5rem]'} items-center gap-2 text-[11px]"
                      >
                        <span
                          class="min-w-0 truncate font-semibold text-[var(--color-text-secondary)]"
                          >{provider.name}</span
                        >
                        <span
                          class="text-right font-mono tabular-nums text-[var(--color-text-primary)]"
                        >
                          {provider.subscription
                            ? formatUsd(0)
                            : provider.hasKnownCost
                              ? formatUsd(provider.spendUsd ?? 0)
                              : provider.apiEquivalentUsd != null
                                ? formatUsd(0)
                                : USD_UNKNOWN}
                        </span>
                        {#if showSubscriptionApiEquivalent}
                          <span
                            class="text-right font-mono tabular-nums text-[var(--color-text-secondary)]"
                          >
                            {provider.apiEquivalentUsd != null
                              ? formatUsd(provider.apiEquivalentUsd)
                              : provider.hasKnownCost && !provider.subscription
                                ? formatUsd(provider.spendUsd ?? 0)
                                : '—'}
                          </span>
                        {/if}
                      </div>
                      {#each provider.models ?? [] as model (model.model)}
                        <div
                          class="ml-2 grid {showSubscriptionApiEquivalent ? 'grid-cols-[minmax(0,1fr)_5rem_5.5rem]' : 'grid-cols-[minmax(0,1fr)_5rem]'} items-center gap-2 py-0.5 text-[11px] text-[var(--color-text-muted)]"
                        >
                          <span class="min-w-0 truncate font-mono"
                            >{formatModelDisplayName(model.model, {
                              provider: provider.name,
                              displayName: model.displayName,
                            })}</span
                          >
                          <span class="shrink-0 text-right font-mono tabular-nums">
                            {model.subscription
                              ? formatUsd(0)
                              : model.hasKnownCost
                                ? formatUsd(model.spendUsd ?? 0)
                                : model.apiEquivalentUsd != null
                                  ? formatUsd(0)
                                  : USD_UNKNOWN}
                          </span>
                          {#if showSubscriptionApiEquivalent}
                            <span class="shrink-0 text-right font-mono tabular-nums">
                              {model.apiEquivalentUsd != null
                                ? formatUsd(model.apiEquivalentUsd)
                                : model.hasKnownCost && !model.subscription
                                  ? formatUsd(model.spendUsd ?? 0)
                                  : '—'}
                            </span>
                          {/if}
                        </div>
                      {/each}
                    </div>
                  {/each}
                </div>
              {/if}
              <div
                class="mt-2 flex items-center justify-between gap-2 border-t pt-1.5 text-[11px]"
                style="color: var(--color-text-muted); border-color: var(--color-border);"
              >
                <span>Click to open billing</span>
                <ChevronRight size={10} />
              </div>
            </button>
          {/if}
        {/if}
        {#if primaryGoal}
          <button
            type="button"
            class="pointer-events-auto relative z-10 inline-flex min-w-0 shrink-0 items-center gap-1 truncate rounded px-1 py-0.5 font-semibold"
            style="color: var(--color-accent); background: color-mix(in srgb, var(--color-accent) 12%, transparent);"
            title={sessionGoals.map((goal) => goal.objective).join('\n')}
            aria-label={`${sessionGoals.length > 1 ? `${sessionGoals.length} goals assigned to this chat` : `Goal ${primaryGoal.status}: ${primaryGoal.objective}`}. Active time ${formatGoalRuntime(primaryGoal, goalClock)}`}
            onclick={(event) => {
              event.stopPropagation();
              onOpenGoal(session.id, primaryGoal.id);
            }}
          >
            <Target size={8} class="shrink-0" />
            <span class="truncate">
              {sessionGoals.length > 1
                ? `${sessionGoals.length} goals`
                : primaryGoal.status === 'blocked'
                  ? 'blocked'
                  : primaryGoal.status === 'paused'
                    ? 'paused'
                    : `${goalProgress(primaryGoal)}%`}
            </span>
          </button>
        {/if}
        <span class="min-w-0 shrink-0 truncate">{session.messageCount} {session.messageCount === 1 ? 'msg' : 'msgs'}</span>
      </div>
    </div>

    {#if !isGuidedDemo}
      <div
        class="session-actions pointer-events-auto absolute right-1 z-10 flex items-center gap-0.5 rounded-md p-0.5"
      >
        <span class="session-action-wrap">
          <button
            type="button"
            class="session-action"
            onclick={(event) => onOpenActionsMenu(event, session)}
            ondblclick={(event) => event.stopPropagation()}
            aria-label={`Chat actions for ${session.title}`}
            aria-haspopup="menu"
            aria-expanded={chatActionsMenu?.sessionId === session.id}
            aria-controls={chatActionsMenu?.sessionId === session.id
              ? chatActionsMenu.id
              : undefined}
            title="Chat actions"
            oncontextmenu={(event) => onActionsContextMenu(event, session)}
            onkeydown={(event) => onActionsMenuKey(event, session)}
          >
            <MoreHorizontal size={12} />
          </button>
        </span>
        <span class="session-action-wrap">
          <button
            type="button"
            class="session-action {chatSidebarPrefs.isPinned(session.id)
              ? 'session-action-pin-active'
              : ''}"
            title={chatSidebarPrefs.isPinned(session.id) ? 'Unpin chat' : 'Pin chat'}
            aria-label={chatSidebarPrefs.isPinned(session.id) ? 'Unpin chat' : 'Pin chat'}
            onclick={(event) => {
              event.stopPropagation();
              onTogglePin(session.id);
            }}
          >
            <Pin size={11} />
          </button>
        </span>
      </div>
    {/if}
  {/if}
</div>
<style>
  /* Tracked-price card. It is portalled to <body> (so no ancestor stacking
     context can trap it) and layered at the tooltip level, which sits above
     modals and drawers — this readout must never be hidden by another window.
     It is a button, so re-assert the pointer and text-align resets Tailwind's
     preflight applies to form controls. */
  .cost-billing-popover {
    z-index: var(--z-tooltip);
    cursor: pointer;
    text-align: left;
    font-family: var(--font-sans);
    font-size: var(--text-xs);
    line-height: var(--leading-normal);
    color: var(--color-text-primary);
  }

  .cost-billing-popover:hover {
    border-color: var(--color-border-bright);
  }

  .cost-billing-popover:focus-visible {
    outline: 2px solid color-mix(in srgb, var(--color-accent) 70%, transparent);
    outline-offset: 2px;
  }

  .session-title-unread {
    font-weight: var(--font-semibold);
  }

  .session-unread-dot {
    position: absolute;
    top: 5px;
    right: 0;
    width: 7px;
    height: 7px;
    border-radius: var(--radius-full);
    background: var(--color-accent);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--color-accent) 18%, transparent);
  }

  .session-copy.has-unread {
    padding-right: 12px;
  }

  .session-row.has-unread .session-actions {
    right: 20px;
  }

  /* Lineage: a fork or agent-created chat sits under its source, drawn with a
     short guide so the nesting reads without a heavy tree. */
  .session-row.lineage-child::before {
    content: '';
    position: absolute;
    top: 6px;
    bottom: 6px;
    left: -8px;
    width: 1px;
    background: var(--color-border);
  }

  .lineage-glyph {
    display: inline-flex;
    align-items: center;
    color: var(--color-text-muted);
  }

  .lineage-toggle {
    color: var(--color-text-muted);
  }

  .lineage-toggle:hover {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }

  .lineage-toggle:focus-visible {
    outline: 2px solid color-mix(in srgb, var(--color-accent) 70%, transparent);
    outline-offset: 1px;
  }

  .session-row {
    isolation: isolate;
    transition:
      background-color var(--duration-normal) var(--ease-out),
      border-color var(--duration-normal) var(--ease-out),
      box-shadow var(--duration-normal) var(--ease-out);
  }

  .session-row:hover,
  .session-row:focus-within {
    z-index: 1;
    /* Hover is a quiet fill only; the accent edge is reserved for the open
       chat so the two states never read alike. */
    background: color-mix(in srgb, var(--color-accent) 4%, var(--color-surface-2));
  }

  .session-row.active-session {
    background: color-mix(in srgb, var(--color-accent) 9%, var(--color-surface-1));
    border-color: color-mix(in srgb, var(--color-accent) 32%, transparent);
    box-shadow:
      inset 2px 0 0 var(--color-accent),
      inset 0 1px 0 color-mix(in srgb, var(--color-accent) 6%, transparent);
  }

  .status-cell {
    background: transparent;
    border: 1px solid transparent;
  }

  .status-cell.is-running {
    background: transparent;
    border-color: transparent;
  }

  .session-copy {
    transition:
      padding-right var(--duration-fast) var(--ease-out),
      opacity var(--duration-fast) var(--ease-out);
  }

  .session-actions {
    opacity: 0;
    transform: translateX(3px);
    background: color-mix(in srgb, var(--color-accent) 4%, var(--color-surface-2));
    box-shadow: -8px 0 12px color-mix(in srgb, var(--color-accent) 4%, var(--color-surface-2));
    transition:
      opacity var(--duration-fast) var(--ease-out),
      transform var(--duration-fast) var(--ease-out);
  }

  .session-action-wrap {
    position: relative;
    display: flex;
  }

  .session-action {
    display: flex;
    width: 22px;
    height: 22px;
    align-items: center;
    justify-content: center;
    border: 1px solid transparent;
    border-radius: var(--radius-sm);
    color: var(--color-text-muted);
    transition:
      color var(--duration-fast) var(--ease-out),
      background-color var(--duration-fast) var(--ease-out),
      border-color var(--duration-fast) var(--ease-out),
      transform var(--duration-fast) var(--ease-out);
  }

  .session-action:hover {
    color: var(--color-text-primary);
    background: var(--color-surface-4);
    border-color: color-mix(in srgb, var(--color-accent) 18%, transparent);
  }

  .session-action:active {
    transform: scale(0.92);
  }

  .session-action:disabled {
    cursor: wait;
    opacity: 0.55;
  }

  .session-action-pin-active {
    color: var(--color-accent);
  }

  .session-row:hover .session-actions,
  .session-row:focus-within .session-actions {
    opacity: 1;
    transform: translateX(0);
  }

  .session-row:hover .session-copy,
  .session-row:focus-within .session-copy {
    padding-right: 62px;
  }

  .approval-badge {
    color: var(--color-warning);
    background: var(--color-warning-bg);
  }

  .session-row.drag-over {
    border-color: var(--color-accent);
    background: color-mix(in srgb, var(--color-accent) 8%, var(--color-surface-2));
  }
  .session-row.drag-before::after,
  .session-row.drag-after::after {
    content: '';
    position: absolute;
    left: 4px;
    right: 4px;
    height: 2px;
    border-radius: 2px;
    background: var(--color-accent);
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--color-accent) 35%, transparent);
    pointer-events: none;
    z-index: 30;
  }
  .session-row.drag-before::after {
    top: -1px;
  }
  .session-row.drag-after::after {
    bottom: -1px;
  }
  .session-row.dragging {
    opacity: 0.5;
  }

  @media (prefers-reduced-motion: reduce) {
    .session-row,
    .session-actions,
    .session-action {
      transition: none;
    }
  }
</style>
