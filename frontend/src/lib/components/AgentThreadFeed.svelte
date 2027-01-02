<script lang="ts">
  import { fade } from 'svelte/transition';
  import type { AgentIdentity, AgentStatus } from '@koryphaios/shared';
  import type { FeedEntryLocal } from '$lib/types';
  import FeedEntry from './FeedEntry.svelte';
  import VirtualList from './VirtualList.svelte';
  import ChatLoading from './ChatLoading.svelte';
  import AnimatedStatusIcon from './AnimatedStatusIcon.svelte';
  import ToolActivityIcon from './ToolActivityIcon.svelte';
  import ArrowDown from 'lucide-svelte/icons/arrow-down';
  import SteeringStatus from './SteeringStatus.svelte';
  import { untrack } from 'svelte';
  import { createAutoScroll } from '$lib/utils/autoscroll.svelte';
  import { estimateFeedHeight as estimateRowHeight } from '$lib/utils/estimate-row-height';
  import { feedStore } from '$lib/stores/feed.svelte';
  import { wsStore } from '$lib/stores/websocket.svelte';
  import { agentStore } from '$lib/stores/agents.svelte';
  import { sessionStore } from '$lib/stores/sessions.svelte';
  import { toastStore } from '$lib/stores/toast.svelte';
  import X from 'lucide-svelte/icons/x';
  import { formatModelDisplayName } from '$lib/utils/model-picker-options';
  import { TERMINAL_AGENT_STATUSES } from '$lib/stores/run-state-core';
  import {
    agentElapsedMs,
    agentStatusInfo,
    describeToolActivity,
    formatElapsed,
    providerLabel,
  } from '$lib/utils/agent-presentation';

  interface Props {
    agent: {
      identity: AgentIdentity;
      status: AgentStatus;
      statusDetail?: string;
      sessionId: string;
      reasoningLevel?: string;
      startedAt?: number;
      endedAt?: number;
      stopReason?: 'cancelled';
    };
    feed: FeedEntryLocal[];
    isStreaming?: boolean;
    onClose?: () => void;
  }

  let { agent, feed, isStreaming = false, onClose }: Props = $props();
  let statusInfo = $derived(agentStatusInfo(agent.status, agent));
  let isTerminal = $derived(TERMINAL_AGENT_STATUSES.has(agent.status));
  let currentTool = $derived(agentStore.getAgentCurrentTool(agent.sessionId, agent.identity.id));
  let currentActivity = $derived(
    statusInfo.live ? describeToolActivity(currentTool, 64) : '',
  );
  let headerToolEntry = $derived<FeedEntryLocal | undefined>(
    agent.status === 'tool_calling' && currentTool
      ? {
          id: `thread-tool-${agent.identity.id}`,
          timestamp: 0,
          type: 'tool_call',
          agentId: agent.identity.id,
          agentName: agent.identity.name,
          glowClass: '',
          text: '',
          metadata: { sessionId: agent.sessionId, toolCall: currentTool },
        }
      : undefined,
  );
  // Header clock: ticks once a second while the agent runs, frozen after.
  let now = $state(Date.now());
  $effect(() => {
    if (isTerminal || agent.startedAt === undefined) return;
    now = Date.now();
    const timer = setInterval(() => (now = Date.now()), 1000);
    return () => clearInterval(timer);
  });
  let elapsedLabel = $derived(formatElapsed(agentElapsedMs(agent, now)));
  let feedContainer = $state<HTMLDivElement>();
  let virtualList = $state<VirtualList<FeedEntryLocal>>();
  let expandedGroups = $state<Set<string>>(new Set());

  // -- Autoscroll ----------------------------------------------------------
  let scrollEl = $derived<HTMLDivElement | undefined>(
    feed.length === 0 ? feedContainer : virtualList?.getScrollElement(),
  );
  const autoScrollCtl = createAutoScroll(() => scrollEl, { threshold: 100 });

  // Attach the scroll/observer listeners whenever the container element
  // changes (e.g. empty-state ↔ VirtualList).
  $effect(() => {
    void scrollEl;
    untrack(() => autoScrollCtl.attach());
  });

  // The scroll state belongs to one (session, thread) pair, not to the feed
  // component. Reset following whenever the reader opens a different one so
  // its first paint is bottom-anchored rather than inheriting a parked
  // position from the chat they just left.
  let threadViewKey = $derived(`${agent.sessionId}:${agent.identity.id}`);
  let landedThreadKey = $state('');
  $effect(() => {
    const key = threadViewKey;
    if (!key) return;
    void key;
    untrack(() => {
      landedThreadKey = '';
      // Opening a thread is not following a live agent. The list positions the
      // transcript; autoscroll stays inert until the open has landed.
      autoScrollCtl.setSuspended(true);
      autoScrollCtl.setFollow(true);
    });
  });

  // Hold an opaque surface over the mounted transcript until its opening
  // layout has stopped measuring. No visible scroll into place on reopen.
  let showLoadingSurface = $derived(
    wsStore.isLoadingSession || (feed.length > 0 && landedThreadKey !== threadViewKey),
  );

  function handleTranscriptLanded() {
    landedThreadKey = untrack(() => threadViewKey);
    // The transcript is placed. From here autoscroll may follow the agent.
    autoScrollCtl.setSuspended(false);
  }

  // Per-token streaming signal: tracks the text length of the last
  // (streaming) entry so we can keep the view pinned during fast
  // streaming.
  let streamingTextSig = $derived.by(() => {
    const last = feed[feed.length - 1];
    return last?.text?.length ?? 0;
  });

  // Pin on per-token text growth (no counter increment).
  $effect(() => {
    void streamingTextSig;
    autoScrollCtl.requestPin();
  });

  // Bump the "N new messages" counter only when a *new entry* is added
  // to the feed (not on per-token updates of an existing entry).
  $effect(() => {
    void feed.length;
    autoScrollCtl.notifyNewEntry();
  });

  // Opening a thread (or swapping the container, e.g. empty-state →
  // VirtualList) is positioned by the list itself: it lands on the newest
  // entry, or restores a reader who had deliberately scrolled up, and reports
  // which of those happened. Forcing a jump here would undo that restore and
  // animate the view back down after a reopened thread had already painted.

  function estimateFeedHeight(entry: FeedEntryLocal): number {
    return estimateRowHeight(entry);
  }

  function toggleGroup(id: string) {
    if (expandedGroups.has(id)) expandedGroups.delete(id);
    else expandedGroups.add(id);
    expandedGroups = new Set(expandedGroups);
  }

  function noopSelect() {}

  async function deleteThreadEntry(entry: FeedEntryLocal, messageId?: string) {
    try {
      await feedStore.deleteEntry(entry, messageId);
      const sessionId = sessionStore.activeSessionId;
      if (sessionId) agentStore.applySessionFeedVisibility(sessionId);
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Feed entry deletion failed.';
      toastStore.error(detail);
    }
  }

  function refreshThreadVisibility() {
    const sessionId = sessionStore.activeSessionId;
    if (sessionId) agentStore.applySessionFeedVisibility(sessionId);
  }

</script>

<div class="flex flex-col flex-1 overflow-hidden">
  <div class="panel-header flex items-center justify-between">
    <div class="flex items-center gap-3 min-w-0">
      {#if headerToolEntry}
        <ToolActivityIcon entry={headerToolEntry} size={16} />
      {:else}
        <AnimatedStatusIcon status={agent.status} size={16} isStatic={!statusInfo.live} />
      {/if}
      <div class="min-w-0">
        <div class="panel-title flex items-center gap-2 min-w-0">
          <span class="truncate" title={agent.identity.name}>{agent.identity.name}</span>
        </div>
        <!-- Status in words next to the glyph, then what it is doing right
             now; fixed one-line height so a status change never shifts the
             transcript below. -->
        <div class="thread-status" data-testid="agent-thread-status" aria-live="polite">
          <span class="status-label" data-tone={statusInfo.tone} title={agent.statusDetail}>{statusInfo.label}</span>
          {#if currentActivity}<span class="sep" aria-hidden="true">·</span><span class="activity">{currentActivity}</span>{/if}
          {#if elapsedLabel}<span class="sep" aria-hidden="true">·</span><span class="tabular-nums">{elapsedLabel}</span>{/if}
        </div>
        <div class="thread-meta">
          {providerLabel(agent.identity.provider)} · {formatModelDisplayName(agent.identity.model, { provider: agent.identity.provider })} · {agent.identity.domain}
        </div>
      </div>
    </div>
    {#if onClose}
      <button
        type="button"
        class="worker-control-button danger ml-4 shrink-0"
        onclick={() => onClose?.()}
        title={isTerminal ? `Close ${agent.identity.name}` : `Stop ${agent.identity.name} and close its card`}
      >
        <X size={13} /> {isTerminal ? 'Close worker' : 'Stop worker'}
      </button>
    {/if}
  </div>

  {#key `${agent.sessionId}:${agent.identity.id}`}
    <SteeringStatus sessionId={agent.sessionId} agentId={agent.identity.id} running={isStreaming} />
  {/key}

  <div class="relative flex-1 min-h-0 overflow-hidden">
    {#if wsStore.isLoadingSession}
      <ChatLoading />
    {:else if feed.length === 0}
    <div bind:this={feedContainer} class="absolute inset-0 overflow-y-auto p-4 feed-scroll">
      <div class="flex h-full items-center justify-center">
        <p class="thread-empty" data-testid="agent-thread-empty">
          {#if statusInfo.live}
            {agent.identity.name} is starting. Its work appears here as it happens; you can steer it from the composer.
          {:else if agent.status === 'waiting'}
            {agent.identity.name} is waiting for the provider.
          {:else if statusInfo.group === 'failed'}
            {agent.identity.name} stopped with an error before writing anything. Send a message below to retry with new instructions.
          {:else}
            No messages yet. Anything Kory or you send {agent.identity.name} appears here.
          {/if}
        </p>
      </div>
    </div>
    {:else}
      <div class="absolute inset-0">
        <VirtualList
          bind:this={virtualList}
          items={feed}
          estimateHeight={estimateFeedHeight}
          follow={autoScrollCtl.follow}
          resetKey={threadViewKey}
          onLanded={handleTranscriptLanded}
          onRestoreState={(state) => autoScrollCtl.setFollow(state.follow)}
          class="h-full p-4 feed-scroll"
        >
          {#snippet row(entry, i)}
            <div class="pb-3">
              <FeedEntry
                {entry}
                isSelected={false}
                isExpanded={expandedGroups.has(entry.id)}
                isStreaming={i === feed.length - 1 && isStreaming}
                onSelect={noopSelect}
                onToggleGroup={() => toggleGroup(entry.id)}
                onDelete={(_event, target) => deleteThreadEntry(entry, target?.messageId)}
                onUserVisibilityChanged={refreshThreadVisibility}
              />
            </div>
          {/snippet}
        </VirtualList>
      </div>
    {/if}

    {#if !wsStore.isLoadingSession && showLoadingSurface && feed.length > 0}
      <ChatLoading cover />
    {/if}

  {#if !showLoadingSurface && !autoScrollCtl.follow}
    <div
      transition:fade={{ duration: 150 }}
      class="absolute bottom-4 left-1/2 z-10 -translate-x-1/2 pointer-events-none"
    >
      <button
        onclick={() => autoScrollCtl.jumpToBottom('instant')}
        class="pointer-events-auto flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium shadow-lg backdrop-blur-sm motion-safe:transition-transform motion-safe:hover:scale-105 motion-safe:active:scale-95"
        style="background: var(--color-surface-2); border-color: var(--color-border); color: var(--color-text-secondary); box-shadow: 0 4px 16px color-mix(in srgb, var(--color-surface-0) 55%, transparent);"
        aria-label="Scroll to bottom"
      >
        <ArrowDown size={12} />
        <span>
          {#if autoScrollCtl.unseenCount > 0}
            {autoScrollCtl.unseenCount} new {autoScrollCtl.unseenCount === 1 ? 'message' : 'messages'}
          {:else}
            Jump to bottom
          {/if}
        </span>
      </button>
    </div>
  {/if}
  </div><!-- /relative wrapper -->
  </div><!-- /outer -->

<style>
  .worker-control-button {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    border: 1px solid var(--color-border);
    border-radius: 6px;
    padding: 4px 7px;
    color: var(--color-text-secondary);
    font-size: 11px;
  }
  .worker-control-button:hover { background: var(--color-surface-2); color: var(--color-text-primary); }
  .worker-control-button:disabled { cursor: default; opacity: 0.45; }
  .worker-control-button.danger:hover { color: var(--color-error); }
  .thread-status { display: flex; align-items: center; gap: 6px; min-width: 0; height: 18px; margin-top: 2px; font-size: 12px; color: var(--color-text-secondary); white-space: nowrap; }
  .thread-status .activity { min-width: 0; overflow: hidden; text-overflow: ellipsis; font-family: var(--font-mono); font-size: 11px; color: var(--color-text-muted); }
  .thread-status .sep { color: var(--color-text-muted); opacity: .7; }
  .status-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; font-weight: 500; }
  .status-label[data-tone='error'] { color: color-mix(in srgb, var(--color-error) 78%, var(--color-text-primary)); }
  .status-label[data-tone='attention'] { color: color-mix(in srgb, var(--color-warning) 70%, var(--color-text-primary)); }
  .thread-meta { margin-top: 1px; font-size: 11px; color: var(--color-text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .thread-empty { max-width: 32rem; margin: 0; font-size: 13px; line-height: 1.6; color: var(--color-text-secondary); text-align: center; }
</style>
