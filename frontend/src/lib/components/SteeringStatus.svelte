<script lang="ts">
  import { tick, untrack } from 'svelte';
  import ArrowUp from 'lucide-svelte/icons/arrow-up';
  import ArrowDown from 'lucide-svelte/icons/arrow-down';
  import Check from 'lucide-svelte/icons/check';
  import GripVertical from 'lucide-svelte/icons/grip-vertical';
  import Pencil from 'lucide-svelte/icons/pencil';
  import X from 'lucide-svelte/icons/x';
  import { agentStore } from '$lib/stores/agents.svelte';
  import { onRealtimeReconnect } from '$lib/stores/realtime-bus';
  import { toastStore } from '$lib/stores/toast.svelte';
  import { copyText } from '$lib/utils/clipboard';
  import ConfirmDialog from './ConfirmDialog.svelte';

  interface Props {
    sessionId: string;
    agentId?: string;
    running?: boolean;
  }

  let { sessionId, agentId = 'kory-manager', running = false }: Props = $props();
  const snapshot = $derived(agentStore.getSteeringSnapshot(sessionId, agentId));
  const queued = $derived(snapshot.commands.filter((item) => item.status === 'queued'));
  const ordinary = $derived(queued.filter((item) => !item.priority));
  const rows = $derived(snapshot.commands.filter((item) =>
    item.status === 'queued' || item.status === 'uncertain',
  ));
  let unavailableWorkers = $state<{ sessionId: string; ids: string[] } | null>(null);
  const recoveredRows = $derived(
    agentId === 'kory-manager' && unavailableWorkers?.sessionId === sessionId
      ? unavailableWorkers.ids.flatMap((workerId) => {
          const { commands, revision } = agentStore.getSteeringSnapshot(sessionId, workerId);
          return commands
            .filter((item) => item.status === 'uncertain' && item.error === 'worker_thread_unavailable')
            .map((item) => ({ item, revision }));
        })
      : [],
  );

  let busy = $state(false);
  let editingId = $state<string | null>(null);
  let editDraft = $state('');
  let editRevision: number | undefined;
  let dragRevision: number | undefined;
  let clearRevision: number | undefined;
  let editRow: HTMLLIElement | null;
  let editInput = $state<HTMLInputElement>();
  let draggedId = $state<string | null>(null);
  let dragOverId = $state<string | null>(null);
  let clearOpen = $state(false);
  let dismiss = $state<{ id: string; revision?: number; sessionId: string; agentId: string } | null>(null);
  const dismissIsVisible = $derived.by(() => {
    const pending = dismiss;
    if (!pending || pending.sessionId !== sessionId) return false;
    if (pending.agentId === agentId) {
      return rows.some((item) => item.id === pending.id && item.status === 'uncertain');
    }
    return recoveredRows.some(({ item }) => item.agentId === pending.agentId && item.id === pending.id);
  });
  const reviewOnly: Record<string,string> = {
    worker_thread_unavailable: 'This worker was interrupted. Review its work before resending.',
    legacy_input_incomplete: 'An older message is missing some of its input. Review it before resending.',
    interrupted_run: 'The app restarted during this task. Review the transcript before continuing.',
  };

  $effect(() => {
    const viewedSessionId = sessionId;
    const viewedAgentId = agentId;
    unavailableWorkers = null;
    dismiss = null;
    if (!viewedSessionId) return;
    let refreshRevision = 0;
    async function refresh() {
      const revision = ++refreshRevision;
      const ids = await agentStore.loadAgentSteeringQueue(viewedSessionId, viewedAgentId)
        .catch(() => undefined);
      if (revision !== refreshRevision || viewedAgentId !== 'kory-manager' || !ids) return;
      unavailableWorkers = ids.length ? { sessionId: viewedSessionId, ids } : null;
      for (const id of ids) {
        void agentStore.loadAgentSteeringQueue(viewedSessionId, id).catch(() => undefined);
      }
    }
    // Loading compares and replaces the reactive snapshot. Subscribe to the
    // selected identities only, otherwise every response triggers another GET.
    untrack(() => void refresh());
    const unsubscribe = onRealtimeReconnect(() => void refresh());
    return () => {
      refreshRevision++;
      unsubscribe();
    };
  });

  function preview(text: string): string {
    const flat = text.replace(/\s+/g, ' ').trim();
    return flat.length > 140 ? `${flat.slice(0, 140)}…` : flat || 'Message with attachments';
  }

  async function mutate(operation: () => Promise<unknown>) {
    if (busy) return false;
    busy = true;
    try {
      await operation();
      return true;
    } catch (error) {
      toastStore.error(error instanceof Error ? error.message : 'Could not update the message queue.');
      return false;
    } finally {
      busy = false;
    }
  }

  function copyMessage(content: string) {
    return mutate(async () => {
      await copyText(content);
      toastStore.success('Message text copied.');
    });
  }

  async function startEdit(id: string, content: string, trigger: HTMLButtonElement) {
    if (busy) return;
    editRow = trigger.closest('li');
    editingId = id;
    editDraft = content;
    editRevision = snapshot.revision;
    await tick();
    editInput?.focus();
    editInput?.select();
  }

  async function finishEdit() {
    const row = editRow;
    const active = document.activeElement;
    const restoreFocus = active === document.body || row?.contains(active);
    editingId = null;
    await tick();
    if (restoreFocus) row?.querySelector<HTMLButtonElement>('button.steer-text')?.focus();
  }

  async function saveEdit(id: string) {
    const content = editDraft.trim();
    if (!content) return;
    if (await mutate(() => agentStore.editAgentSteering(sessionId, agentId, id, content, editRevision))) {
      await finishEdit();
    }
  }

  function reorder(id: string, beforeId: string | null, expectedRevision = snapshot.revision) {
    return mutate(() => agentStore.reorderAgentSteering(sessionId, agentId, id, beforeId, expectedRevision));
  }

  function endDrag() {
    draggedId = null;
    dragOverId = null;
  }

  function drop(targetId: string, targetIndex: number) {
    const sourceId = draggedId;
    const sourceIndex = ordinary.findIndex((item) => item.id === sourceId);
    endDrag();
    if (!sourceId || sourceId === targetId || sourceIndex < 0 || targetIndex < 0) return;
    void reorder(sourceId, sourceIndex < targetIndex
      ? ordinary[targetIndex + 1]?.id ?? null
      : targetId, dragRevision);
  }
</script>

{#if rows.length || snapshot.paused}
  <section class="steer-queue" data-testid="steering-wait" aria-live="polite" aria-label="Queued messages">
    <div class="steer-queue-label" data-testid="steering-wait-title">
      <span>{snapshot.paused
        ? `Queue paused (${queued.length})`
        : queued.length ? `Queued (${queued.length})` : 'Message delivery'}</span>
      {#if snapshot.paused}
        <button type="button" class="steer-now-btn" disabled={busy}
          onclick={() => void mutate(() => agentStore.resumeSteering(sessionId, agentId))}>Resume</button>
        <button type="button" class="steer-now-btn" disabled={busy || !queued.length}
          onclick={() => { clearRevision = snapshot.revision; clearOpen = true; }}>Clear Queue</button>
      {:else if queued.length}
        {#if !running}<span class="steer-queue-sub">Starting next…</span>{/if}
        <button type="button" class="steer-now-btn" disabled={busy}
          onclick={() => void mutate(() => agentStore.pauseSteering(sessionId,agentId))}>Pause queue</button>
      {/if}
    </div>
    <ul class="steer-queue-list">
      {#each rows as item (item.id)}
        {@const index = ordinary.findIndex((entry) => entry.id === item.id)}
        {@const reorderable = index >= 0 && ordinary.length > 1}
        <li
          class="steer-row"
          class:is-dragging={draggedId === item.id}
          class:is-drag-over={dragOverId === item.id}
          draggable={reorderable && editingId !== item.id && !busy}
          ondragstart={(event) => {
            draggedId = item.id;
            dragRevision = snapshot.revision;
            event.dataTransfer?.setData('text/plain', item.id);
          }}
          ondragover={(event) => {
            if (!reorderable || !draggedId || draggedId === item.id) return;
            event.preventDefault();
            dragOverId = item.id;
          }}
          ondragleave={() => { if (dragOverId === item.id) dragOverId = null; }}
          ondrop={(event) => { event.preventDefault(); drop(item.id, index); }}
          ondragend={endDrag}
          data-testid="steering-queue-row"
        >
          {#if reorderable}
            <span class="steer-grip" title="Drag to reorder" aria-hidden="true"><GripVertical size={12} /></span>
          {/if}
          {#if item.status === 'uncertain'}
            {@const notice = item.error && Object.hasOwn(reviewOnly,item.error) ? reviewOnly[item.error] : undefined}
            <div class="steer-message">
              <span class="steer-text" title={item.content}>{preview(item.content)}</span>
              <span class="steer-queue-sub">{notice || item.error || 'Delivery unconfirmed'}</span>
            </div>
            <div class="steer-actions">
              {#if notice}
                {#if item.content}
                  <button type="button" class="steer-now-btn" disabled={busy}
                    onclick={() => void copyMessage(item.content)}>Copy text</button>
                {/if}
              {:else}
                <button type="button" class="steer-now-btn" disabled={busy}
                  title={item.error ? 'Retry this queued message' : 'The provider may have received this message'}
                  onclick={() => void mutate(() => agentStore.retrySteering(sessionId, agentId, item.id))}>Retry</button>
              {/if}
              <button type="button" class="steer-icon-btn" disabled={busy} aria-label="Dismiss message"
                onclick={() => { dismiss={id:item.id,sessionId,agentId,revision:snapshot.revision}; }}><X size={12}/></button>
            </div>
          {:else if editingId === item.id}
            <input
              bind:this={editInput}
              bind:value={editDraft}
              class="steer-edit-input"
              aria-label="Edit queued message"
              data-testid="steering-edit-input"
              disabled={busy}
              onkeydown={(event) => {
                if (event.key === 'Enter') { event.preventDefault(); void saveEdit(item.id); }
                if (event.key === 'Escape') { event.stopPropagation(); void finishEdit(); }
              }}
            />
            <div class="steer-actions">
              <button type="button" class="steer-icon-btn" data-testid="steering-save-edit"
                aria-label="Save edited message" disabled={busy || !editDraft.trim()}
                onclick={() => void saveEdit(item.id)}><Check size={13} /></button>
              <button type="button" class="steer-icon-btn" aria-label="Cancel editing" disabled={busy}
                onclick={() => void finishEdit()}><X size={13} /></button>
            </div>
          {:else}
            <div class="steer-message">
              <button type="button" class="steer-text" title={item.content} disabled={busy}
                onclick={(event) => void startEdit(item.id, item.content, event.currentTarget)}>{preview(item.content)}</button>
              {#if item.delivery === 'unsupported'}
                <span class="steer-queue-sub">Waiting for next safe point · live injection unavailable</span>
              {:else if item.delivery === 'late'}
                <span class="steer-queue-sub">Waiting for next safe point · previous turn ended</span>
              {/if}
            </div>
            <div class="steer-actions">
              {#if reorderable}
                <button type="button" class="steer-icon-btn" data-testid="steering-move-up"
                  aria-label="Move queued message up" disabled={busy || index === 0}
                  onclick={() => void reorder(item.id, ordinary[index - 1]?.id ?? null)}><ArrowUp size={12} /></button>
                <button type="button" class="steer-icon-btn" data-testid="steering-move-down"
                  aria-label="Move queued message down" disabled={busy || index === ordinary.length - 1}
                  onclick={() => void reorder(item.id, ordinary[index + 2]?.id ?? null)}><ArrowDown size={12} /></button>
              {/if}
              <button type="button" class="steer-icon-btn" data-testid="steering-edit-btn"
                aria-label="Edit queued message" disabled={busy}
                onclick={(event) => void startEdit(item.id, item.content, event.currentTarget)}><Pencil size={12} /></button>
              {#if !snapshot.paused}
                <button type="button" class="steer-now-btn" data-testid="steering-send-now" disabled={busy}
                  onclick={() => void mutate(() => agentStore.sendAgentSteeringNow(sessionId, agentId, item.id))}>
                  {running ? 'Interrupt and run' : 'Run now'}
                </button>
              {/if}
              <button type="button" class="steer-icon-btn danger" data-testid="steering-delete-btn"
                aria-label="Remove queued message" disabled={busy}
                onclick={() => void mutate(() => agentStore.deleteAgentSteering(sessionId, agentId, item.id))}><X size={12} /></button>
            </div>
          {/if}
        </li>
      {/each}
    </ul>
  </section>
{/if}

{#if recoveredRows.length}
  <section class="steer-queue" aria-live="polite" aria-label="Worker messages awaiting review">
    <div class="steer-queue-label">
      <span>Worker messages awaiting review</span>
      <span class="steer-queue-sub">Review completed work before resending.</span>
    </div>
    <ul class="steer-queue-list">
      {#each recoveredRows as { item, revision } (item.id)}
        <li class="steer-row">
          <div class="steer-message">
            <span class="steer-text" title={item.content}>{preview(item.content)}</span>
          </div>
          <div class="steer-actions">
            {#if item.content}
              <button type="button" class="steer-now-btn" disabled={busy}
                onclick={() => void copyMessage(item.content)}>Copy text</button>
            {/if}
            <button type="button" class="steer-now-btn" disabled={busy} aria-label="Dismiss worker message"
              onclick={() => { dismiss = { id: item.id, sessionId, agentId: item.agentId, revision }; }}>
              Dismiss
            </button>
          </div>
        </li>
      {/each}
    </ul>
  </section>
{/if}

<ConfirmDialog
  open={dismissIsVisible}
  title="Dismiss this message?"
  message="Remove this entry from the queue without retrying it. Any work already performed will remain in the chat."
  confirmLabel="Dismiss"
  onConfirm={() => {
    const item = dismissIsVisible ? dismiss : null;
    dismiss = null;
    if (item) void mutate(() => agentStore.dismissSteering(item.sessionId, item.agentId, item.id, item.revision));
  }}
  onCancel={() => (dismiss=null)}
/>

<ConfirmDialog
  open={clearOpen}
  title="Clear queued messages?"
  message="Remove the pending messages for this agent."
  confirmLabel="Clear Queue"
  onConfirm={() => {
    clearOpen = false;
    void mutate(() => agentStore.clearSteering(sessionId, agentId, clearRevision));
  }}
  onCancel={() => (clearOpen = false)}
/>

<style>
  .steer-queue {
    padding: 2px 4px 6px;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .steer-queue-label {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding: 0 4px;
    font-size: 11px;
    font-weight: 500;
    color: var(--color-text-secondary);
    letter-spacing: 0.01em;
  }

  .steer-queue-sub {
    min-width: 0;
    overflow-wrap: anywhere;
    color: var(--color-text-secondary);
    font-size: 11px;
    font-weight: 400;
    line-height: 1.4;
  }

  .steer-queue-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }

  .steer-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 3px 6px;
    min-width: 0;
    padding: 3px 6px;
    border-radius: 6px;
    transition: background-color 120ms ease;
  }

  .steer-row:hover {
    background: color-mix(in srgb, var(--color-surface-2) 70%, transparent);
  }

  .steer-row.is-dragging {
    opacity: 0.45;
  }

  .steer-row.is-drag-over {
    box-shadow: inset 0 2px 0 0 var(--color-accent);
  }

  .steer-grip {
    flex: none;
    display: inline-flex;
    align-items: center;
    color: var(--color-text-muted);
    opacity: 0.5;
    cursor: grab;
  }

  .steer-row:hover .steer-grip {
    opacity: 0.9;
  }

  .steer-message {
    flex: 1 1 14ch;
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 2px 8px;
    min-width: 0;
  }

  .steer-text {
    min-width: 0;
    padding: 0;
    border: none;
    background: transparent;
    text-align: left;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--color-text-secondary);
    font-size: 12px;
  }

  button.steer-text {
    border-radius: 3px;
    cursor: pointer;
  }

  button.steer-text:hover:not(:disabled) {
    color: var(--color-text-primary);
    text-decoration: underline;
  }

  .steer-edit-input {
    flex: 1 1 14ch;
    min-width: 0;
    padding: 2px 6px;
    border: 1px solid var(--color-border-bright);
    border-radius: 4px;
    background: var(--color-surface-1);
    color: var(--color-text-primary);
    font-size: 12px;
  }

  .steer-edit-input:focus {
    border-color: var(--color-text-primary);
    box-shadow: 0 0 0 1px var(--color-text-primary);
  }

  .steer-actions {
    flex: 0 1 auto;
    display: inline-flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    align-items: center;
    gap: 2px;
    min-width: 0;
    margin-inline-start: auto;
  }

  .steer-icon-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 24px;
    height: 24px;
    padding: 0;
    border: none;
    border-radius: 4px;
    background: transparent;
    color: var(--color-text-secondary);
    cursor: pointer;
    transition:
      background-color 120ms ease,
      color 120ms ease;
  }

  .steer-icon-btn:hover:not(:disabled) {
    background: var(--color-surface-2);
    color: var(--color-text-primary);
  }

  .steer-icon-btn.danger:hover:not(:disabled) {
    color: var(--color-danger, #ef4444);
  }

  .steer-icon-btn:disabled {
    opacity: 0.3;
    cursor: default;
  }

  .steer-now-btn {
    display: inline-flex;
    align-items: center;
    min-height: 24px;
    padding: 1px 7px;
    border: 1px solid var(--color-border);
    border-radius: 4px;
    background: var(--color-surface-1);
    color: var(--color-text-primary);
    font-size: 11px;
    font-weight: 600;
    line-height: 1.3;
    cursor: pointer;
    transition: background-color 120ms ease, border-color 120ms ease;
  }

  .steer-now-btn:hover:not(:disabled) {
    border-color: var(--color-border-bright);
    background: var(--color-surface-3);
  }

  .steer-queue button:focus-visible {
    outline: 2px solid var(--color-text-primary);
    outline-offset: 1px;
  }

  .steer-now-btn:disabled {
    opacity: 0.5;
    cursor: default;
  }
</style>
