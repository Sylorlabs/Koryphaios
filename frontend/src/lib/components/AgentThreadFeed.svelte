<script lang="ts">
  import { fade } from 'svelte/transition';
  import type { AgentIdentity, AgentStatus, AgentSteeringCommand } from '@koryphaios/shared';
  import type { FeedEntryLocal } from '$lib/types';
  import FeedEntry from './FeedEntry.svelte';
  import VirtualList from './VirtualList.svelte';
  import ChatLoading from './ChatLoading.svelte';
  import AnimatedStatusIcon from './AnimatedStatusIcon.svelte';
  import ArrowDown from 'lucide-svelte/icons/arrow-down';
  import Send from 'lucide-svelte/icons/send';
  import { untrack } from 'svelte';
  import { createAutoScroll } from '$lib/utils/autoscroll.svelte';
  import { estimateFeedHeight as estimateRowHeight } from '$lib/utils/estimate-row-height';
  import { feedStore } from '$lib/stores/feed.svelte';
  import { wsStore } from '$lib/stores/websocket.svelte';
  import { agentStore } from '$lib/stores/agents.svelte';
  import { sessionStore } from '$lib/stores/sessions.svelte';
  import { toastStore } from '$lib/stores/toast.svelte';
  import X from 'lucide-svelte/icons/x';
  import { apiUrl } from '$lib/utils/api-url';
  import { formatModelDisplayName } from '$lib/utils/model-picker-options';
  import { apiFetch, parseJsonResponse } from '$lib/api.svelte';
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
  // Only messages still waiting belong in the cue. A dispatching or running
  // row is already sent and working; showing it here duplicates the transcript
  // entry the moment it starts.
  let queue = $derived(
    agentStore
      .getAgentSteeringQueue(agent.sessionId, agent.identity.id)
      .filter((item) => item.status === 'queued'),
  );
  let statusInfo = $derived(agentStatusInfo(agent.status, { stopReason: agent.stopReason }));
  let isTerminal = $derived(TERMINAL_AGENT_STATUSES.has(agent.status));
  let currentActivity = $derived(
    statusInfo.live
      ? describeToolActivity(agentStore.getAgentCurrentTool(agent.sessionId, agent.identity.id), 64)
      : '',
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
  let expandedSteering = $state<string | null>(null);
  let editingSteering = $state<string | null>(null);
  let editingText = $state('');
  let steeringLoadedKey = $state('');

  $effect(() => {
    const sessionId = agent.sessionId;
    const agentId = agent.identity.id;
    const key = `${sessionId}:${agentId}`;
    if (!sessionId || !agentId || steeringLoadedKey === key) return;
    steeringLoadedKey = key;
    void agentStore.loadAgentSteeringQueue(sessionId, agentId).catch((error) => {
      if (import.meta.env.DEV) console.warn('Failed to load steering queue', error);
    });
  });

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

  async function queueRequest(path: string, init: RequestInit) {
    const response = await apiFetch(apiUrl(path), init);
    const data = await parseJsonResponse<{ ok?: boolean; data?: AgentSteeringCommand[]; error?: string }>(response);
    if (!response.ok || data.ok === false) throw new Error(data.error ?? 'Steering queue update failed.');
    if (data.data) agentStore.setAgentSteeringQueue(agent.sessionId, agent.identity.id, data.data);
  }

  async function editSteering(id: string) {
    const content = editingText.trim();
    if (!content) return;
    try {
      await queueRequest(`/api/agent/${encodeURIComponent(agent.identity.id)}/steering/${encodeURIComponent(id)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: agent.sessionId, content }),
      });
      editingSteering = null;
    } catch (error) { toastStore.error(error instanceof Error ? error.message : 'Steering update failed.'); }
  }

  async function deleteSteering(id: string) {
    try {
      await queueRequest(`/api/agent/${encodeURIComponent(agent.identity.id)}/steering/${encodeURIComponent(id)}?sessionId=${encodeURIComponent(agent.sessionId)}`, { method: 'DELETE' });
    } catch (error) { toastStore.error(error instanceof Error ? error.message : 'Steering deletion failed.'); }
  }

  /** Start this queued steer now: its agent's current step is stopped and the
   *  message becomes the next turn. */
  async function sendSteeringNow(id: string) {
    try {
      await agentStore.sendAgentSteeringNow(agent.sessionId, agent.identity.id, id);
      toastStore.success('Sent now. The current step was stopped; this message starts next.');
    } catch (error) { toastStore.error(error instanceof Error ? error.message : 'This message could not be sent now.'); }
  }

  async function moveSteering(id: string, direction: -1 | 1) {
    const index = queue.findIndex((item) => item.id === id);
    const target = queue[index + direction];
    if (!target || target.status !== 'queued') return;
    try {
      await queueRequest(`/api/agent/${encodeURIComponent(agent.identity.id)}/steering/reorder`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: agent.sessionId, commandId: id, beforeId: direction < 0 ? target.id : queue[index + 2]?.id ?? null }),
      });
    } catch (error) { toastStore.error(error instanceof Error ? error.message : 'Steering reorder failed.'); }
  }
</script>

<div class="flex flex-col flex-1 overflow-hidden">
  <div class="panel-header flex items-center justify-between">
    <div class="flex items-center gap-3 min-w-0">
      <AnimatedStatusIcon status={agent.status} size={16} isStatic={!statusInfo.live} />
      <div class="min-w-0">
        <div class="panel-title flex items-center gap-2 min-w-0">
          <span class="truncate" title={agent.identity.name}>{agent.identity.name}</span>
        </div>
        <!-- Status in words next to the glyph, then what it is doing right
             now; fixed one-line height so a status change never shifts the
             transcript below. -->
        <div class="thread-status" data-testid="agent-thread-status" aria-live="polite">
          <span class="status-label" data-tone={statusInfo.tone}>{statusInfo.label}</span>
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

  {#if queue.length > 0}
    <section class="steering-queue" aria-label="Queued steering">
      <div class="flex items-center justify-between gap-2">
        <div class="flex items-center gap-2">
          <Send size={13} style="color: var(--color-accent);" />
          <strong>Steering queue</strong>
          <span class="queue-count">{queue.filter((item) => item.status === 'queued').length} queued</span>
        </div>
        <span class="queue-hint">Messages sent while working wait here</span>
      </div>
      <div class="queue-stack">
        {#each queue as item, index (item.id)}
          <article class:expanded={expandedSteering === item.id} class="queue-item">
            <div class="queue-item-main">
              <span class="queue-index">{index + 1}</span>
              <div class="min-w-0 flex-1">
                {#if editingSteering === item.id}
                  <textarea class="queue-editor" aria-label="Edit steering message" bind:value={editingText}></textarea>
                  <div class="queue-actions">
                    <button type="button" onclick={() => void editSteering(item.id)}>Save</button>
                    <button type="button" onclick={() => (editingSteering = null)}>Cancel</button>
                  </div>
                {:else}
                  <button
                    type="button"
                    class="queue-preview"
                    aria-expanded={expandedSteering === item.id}
                    onclick={() => (expandedSteering = expandedSteering === item.id ? null : item.id)}
                  >{item.content}</button>
                  <div class="queue-meta">{item.status} · {new Date(item.createdAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</div>
                {/if}
              </div>
              {#if item.status === 'queued'}
                <div class="queue-actions">
                  <button type="button" aria-label="Move steering up" onclick={() => void moveSteering(item.id, -1)} disabled={index === 0}>↑</button>
                  <button type="button" aria-label="Move steering down" onclick={() => void moveSteering(item.id, 1)} disabled={index === queue.length - 1}>↓</button>
                  <button type="button" aria-label="Edit steering" onclick={() => { editingSteering = item.id; editingText = item.content; }}>Edit</button>
                  <button type="button" class="queue-send-now" aria-label="Send steering now" onclick={() => void sendSteeringNow(item.id)}>Send now</button>
                  <button type="button" aria-label="Delete steering" onclick={() => void deleteSteering(item.id)}>×</button>
                </div>
              {/if}
            </div>
          </article>
        {/each}
      </div>
    </section>
  {/if}

  <div class="relative flex-1 min-h-0 overflow-hidden">
    {#if wsStore.isLoadingSession}
      <ChatLoading />
    {:else if feed.length === 0}
    <div bind:this={feedContainer} class="absolute inset-0 overflow-y-auto p-4 feed-scroll">
      <div class="flex h-full items-center justify-center">
        <p class="thread-empty" data-testid="agent-thread-empty">
          {#if statusInfo.live}
            {agent.identity.name} is starting. Its work appears here as it happens; you can steer it from the composer.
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
  .steering-queue { padding: 10px 16px; border-bottom: 1px solid var(--color-border); background: color-mix(in srgb, var(--color-accent) 5%, var(--color-surface-1)); }
  .queue-count, .queue-hint, .queue-meta { color: var(--color-text-muted); font-size: 11px; }
  .queue-hint { opacity: .8; }
  .queue-stack { display: flex; gap: 6px; margin-top: 8px; overflow: visible; }
  .queue-send-now { color: var(--color-accent); font-weight: 600; }
  .queue-item { min-width: 132px; max-width: 220px; flex: 1; border: 1px solid var(--color-border); border-radius: var(--radius-md); padding: 7px; background: var(--color-surface-2); transition: max-width 180ms ease; }
  .queue-item.expanded, .queue-item:focus-within { max-width: 360px; border-color: var(--color-border-bright); }
  .queue-item-main { display: flex; align-items: flex-start; gap: 7px; }
  .queue-index { display: grid; place-items: center; width: 18px; height: 18px; flex: 0 0 auto; border-radius: 50%; background: var(--color-accent); color: var(--color-on-accent); font-size: 10px; font-weight: 700; }
  .queue-preview { display: -webkit-box; width: 100%; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; text-align: left; color: var(--color-text-primary); font-size: 11px; line-height: 1.35; overflow-wrap: anywhere; }
  .queue-item.expanded .queue-preview { -webkit-line-clamp: 8; line-clamp: 8; }
  .queue-preview:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 2px; border-radius: var(--radius-sm); }
  .thread-status { display: flex; align-items: center; gap: 6px; min-width: 0; height: 18px; margin-top: 2px; font-size: 12px; color: var(--color-text-secondary); white-space: nowrap; }
  .thread-status .activity { min-width: 0; overflow: hidden; text-overflow: ellipsis; font-family: var(--font-mono); font-size: 11px; color: var(--color-text-muted); }
  .thread-status .sep { color: var(--color-text-muted); opacity: .7; }
  .status-label { flex-shrink: 0; font-weight: 500; }
  .status-label[data-tone='error'] { color: color-mix(in srgb, var(--color-error) 78%, var(--color-text-primary)); }
  .status-label[data-tone='attention'] { color: color-mix(in srgb, var(--color-warning) 70%, var(--color-text-primary)); }
  .thread-meta { margin-top: 1px; font-size: 11px; color: var(--color-text-muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .thread-empty { max-width: 32rem; margin: 0; font-size: 13px; line-height: 1.6; color: var(--color-text-secondary); text-align: center; }
  @media (prefers-reduced-motion: reduce) { .queue-item { transition: none; } }
  .queue-actions { display: flex; gap: 3px; margin-top: 5px; }
  .queue-actions button { border: 1px solid var(--color-border); border-radius: 5px; padding: 2px 5px; color: var(--color-text-secondary); font-size: 11px; }
  .queue-actions button:hover:not(:disabled) { color: var(--color-text-primary); background: var(--color-surface-3); }
  .queue-actions button:disabled { opacity: .35; }
  .queue-editor { width: 100%; min-height: 60px; resize: vertical; border: 1px solid var(--color-accent); border-radius: 6px; padding: 5px; background: var(--color-surface-1); color: var(--color-text-primary); font-size: 11px; }
</style>
