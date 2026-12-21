<script lang="ts">
  // Compact, borderless queue of upcoming messages waiting for the active run.
  // Users can reorder (drag or arrows), edit inline, remove, or Steer now to
  // interrupt the running turn and start a queued message immediately.
  import { tick } from 'svelte';
  import ArrowUp from 'lucide-svelte/icons/arrow-up';
  import ArrowDown from 'lucide-svelte/icons/arrow-down';
  import Check from 'lucide-svelte/icons/check';
  import GripVertical from 'lucide-svelte/icons/grip-vertical';
  import Pencil from 'lucide-svelte/icons/pencil';
  import X from 'lucide-svelte/icons/x';
  import Zap from 'lucide-svelte/icons/zap';
  import { agentStore } from '$lib/stores/agents.svelte';
  import { toastStore } from '$lib/stores/toast.svelte';

  interface Props {
    sessionId: string;
    /** Selected worker, if any. Its queue joins the manager's line here. */
    agentId?: string;
    /** Whether a run is currently active. */
    running?: boolean;
  }

  let { sessionId, agentId = '', running = false }: Props = $props();

  const MANAGER_ID = 'kory-manager';
  const PREVIEW_CHARS = 140;

  let busyId = $state<string | null>(null);
  let editingId = $state<string | null>(null);
  let editDraft = $state('');
  let editInputEl = $state<HTMLInputElement | null>(null);
  let draggedId = $state<string | null>(null);
  let draggedAgentId = $state<string | null>(null);
  let dragOverId = $state<string | null>(null);
  let loadedKey = $state('');

  let rows = $derived.by(() => {
    if (!sessionId) return [];
    const queued = (id: string, owner: 'manager' | 'worker') =>
      agentStore
        .getAgentSteeringQueue(sessionId, id)
        .filter((item) => item.status === 'queued')
        .map((command, index, list) => ({
          command,
          agentId: id,
          owner,
          index,
          totalInLane: list.length,
          prevId: index > 0 ? list[index - 1].id : null,
          nextAfterId: index + 2 < list.length ? list[index + 2].id : null,
        }));
    return [
      ...queued(MANAGER_ID, 'manager'),
      ...(agentId ? queued(agentId, 'worker') : []),
    ];
  });

  $effect(() => {
    if (!sessionId) return;
    const key = `${sessionId}:${agentId}`;
    if (loadedKey === key) return;
    loadedKey = key;
    void agentStore
      .loadAgentSteeringQueue(sessionId, MANAGER_ID)
      .catch(() => undefined);
    if (agentId) {
      void agentStore.loadAgentSteeringQueue(sessionId, agentId).catch(() => undefined);
    }
  });

  function preview(text: string): string {
    const flat = text.replace(/\s+/g, ' ').trim();
    return flat.length > PREVIEW_CHARS ? `${flat.slice(0, PREVIEW_CHARS)}…` : flat;
  }

  async function startEdit(row: (typeof rows)[number]) {
    if (busyId) return;
    editingId = row.command.id;
    editDraft = row.command.content;
    await tick();
    editInputEl?.focus();
    editInputEl?.select();
  }

  function cancelEdit() {
    editingId = null;
    editDraft = '';
  }

  async function saveEdit(row: (typeof rows)[number]) {
    const trimmed = editDraft.trim();
    if (!trimmed) {
      await removeRow(row);
      cancelEdit();
      return;
    }
    if (trimmed === row.command.content.trim()) {
      cancelEdit();
      return;
    }
    busyId = row.command.id;
    try {
      await agentStore.editAgentSteering(sessionId, row.agentId, row.command.id, trimmed);
      cancelEdit();
    } catch (error) {
      toastStore.error(
        error instanceof Error ? error.message : 'Could not update queued message.',
      );
    } finally {
      busyId = null;
    }
  }

  async function removeRow(row: (typeof rows)[number]) {
    busyId = row.command.id;
    try {
      await agentStore.deleteAgentSteering(sessionId, row.agentId, row.command.id);
      if (editingId === row.command.id) cancelEdit();
    } catch (error) {
      toastStore.error(
        error instanceof Error ? error.message : 'Could not remove queued message.',
      );
    } finally {
      busyId = null;
    }
  }

  async function moveRow(row: (typeof rows)[number], beforeId: string | null) {
    busyId = row.command.id;
    try {
      await agentStore.reorderAgentSteering(sessionId, row.agentId, row.command.id, beforeId);
    } catch (error) {
      toastStore.error(
        error instanceof Error ? error.message : 'Could not reorder queued message.',
      );
    } finally {
      busyId = null;
    }
  }

  async function steerNow(row: (typeof rows)[number]) {
    busyId = row.command.id;
    try {
      await agentStore.sendAgentSteeringNow(sessionId, row.agentId, row.command.id);
    } catch (error) {
      toastStore.error(
        error instanceof Error ? error.message : 'Could not steer with this message right now.',
      );
    } finally {
      busyId = null;
    }
  }

  function handleDragStart(event: DragEvent, row: (typeof rows)[number]) {
    if (editingId === row.command.id || busyId) {
      event.preventDefault();
      return;
    }
    draggedId = row.command.id;
    draggedAgentId = row.agentId;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', row.command.id);
    }
  }

  function handleDragOver(event: DragEvent, row: (typeof rows)[number]) {
    if (!draggedId || draggedId === row.command.id || draggedAgentId !== row.agentId) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    dragOverId = row.command.id;
  }

  function handleDragEnd() {
    draggedId = null;
    draggedAgentId = null;
    dragOverId = null;
  }

  async function handleDrop(event: DragEvent, targetRow: (typeof rows)[number]) {
    event.preventDefault();
    const sourceId = draggedId;
    const sourceAgentId = draggedAgentId;
    handleDragEnd();
    if (!sourceId || sourceId === targetRow.command.id || sourceAgentId !== targetRow.agentId) {
      return;
    }
    const sourceRow = rows.find((item) => item.command.id === sourceId);
    if (!sourceRow) return;
    const beforeId =
      sourceRow.index < targetRow.index ? targetRow.nextAfterId : targetRow.command.id;
    await moveRow(sourceRow, beforeId);
  }
</script>

{#if rows.length > 0}
  <section class="steer-queue" data-testid="steering-wait" aria-live="polite" aria-label="Queued messages">
    <div class="steer-queue-label" data-testid="steering-wait-title">
      <span>Queued ({rows.length})</span>
      {#if !running}
        <span class="steer-queue-sub">Starting next…</span>
      {/if}
    </div>
    <ul class="steer-queue-list">
      {#each rows as row (row.command.id)}
        {@const isEditing = editingId === row.command.id}
        {@const isBusy = busyId === row.command.id}
        <li
          class="steer-row"
          class:is-dragging={draggedId === row.command.id}
          class:is-drag-over={dragOverId === row.command.id}
          draggable={!isEditing && row.totalInLane > 1}
          ondragstart={(e) => handleDragStart(e, row)}
          ondragover={(e) => handleDragOver(e, row)}
          ondragleave={() => {
            if (dragOverId === row.command.id) dragOverId = null;
          }}
          ondrop={(e) => void handleDrop(e, row)}
          ondragend={handleDragEnd}
          data-testid="steering-queue-row"
        >
          {#if row.totalInLane > 1}
            <span class="steer-grip" title="Drag to reorder" aria-hidden="true">
              <GripVertical size={12} />
            </span>
          {/if}

          {#if row.owner === 'worker'}
            <span class="steer-owner">Worker</span>
          {/if}

          {#if isEditing}
            <input
              bind:this={editInputEl}
              bind:value={editDraft}
              type="text"
              class="steer-edit-input"
              data-testid="steering-edit-input"
              disabled={isBusy}
              onkeydown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void saveEdit(row);
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  cancelEdit();
                }
              }}
            />
            <div class="steer-actions">
              <button
                type="button"
                class="steer-icon-btn accent"
                data-testid="steering-save-edit"
                title="Save (Enter)"
                aria-label="Save edited message"
                disabled={isBusy}
                onclick={() => void saveEdit(row)}
              >
                <Check size={13} />
              </button>
              <button
                type="button"
                class="steer-icon-btn"
                title="Cancel (Esc)"
                aria-label="Cancel editing"
                disabled={isBusy}
                onclick={cancelEdit}
              >
                <X size={13} />
              </button>
            </div>
          {:else}
            <button
              type="button"
              class="steer-text"
              title="Click to edit: {row.command.content}"
              onclick={() => void startEdit(row)}
            >
              {preview(row.command.content)}
            </button>

            <div class="steer-actions">
              {#if row.totalInLane > 1}
                <button
                  type="button"
                  class="steer-icon-btn"
                  data-testid="steering-move-up"
                  title="Move up"
                  aria-label="Move queued message up"
                  disabled={busyId !== null || row.prevId === null}
                  onclick={() => void moveRow(row, row.prevId)}
                >
                  <ArrowUp size={12} />
                </button>
                <button
                  type="button"
                  class="steer-icon-btn"
                  data-testid="steering-move-down"
                  title="Move down"
                  aria-label="Move queued message down"
                  disabled={busyId !== null || row.index >= row.totalInLane - 1}
                  onclick={() => void moveRow(row, row.nextAfterId)}
                >
                  <ArrowDown size={12} />
                </button>
              {/if}
              <button
                type="button"
                class="steer-icon-btn"
                data-testid="steering-edit-btn"
                title="Edit"
                aria-label="Edit queued message"
                disabled={busyId !== null}
                onclick={() => void startEdit(row)}
              >
                <Pencil size={12} />
              </button>
              <button
                type="button"
                class="steer-now-btn"
                data-testid="steering-send-now"
                title="Interrupt current turn and steer with this message now"
                disabled={busyId !== null}
                onclick={() => void steerNow(row)}
              >
                <Zap size={11} aria-hidden="true" />
                <span>{isBusy ? 'Steering…' : 'Steer now'}</span>
              </button>
              <button
                type="button"
                class="steer-icon-btn danger"
                data-testid="steering-delete-btn"
                title="Remove from queue"
                aria-label="Remove queued message"
                disabled={busyId !== null}
                onclick={() => void removeRow(row)}
              >
                <X size={12} />
              </button>
            </div>
          {/if}
        </li>
      {/each}
    </ul>
  </section>
{/if}

<style>
  .steer-queue {
    padding: 2px 4px 6px;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .steer-queue-label {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 0 4px;
    font-size: 11px;
    font-weight: 500;
    color: var(--color-text-muted);
    letter-spacing: 0.01em;
  }

  .steer-queue-sub {
    opacity: 0.8;
    font-weight: 400;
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
    align-items: center;
    gap: 6px;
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

  .steer-owner {
    flex: none;
    color: var(--color-text-muted);
    font-size: 10px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }

  .steer-text {
    flex: 1;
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
    cursor: text;
  }

  .steer-text:hover {
    color: var(--color-text-primary);
  }

  .steer-edit-input {
    flex: 1;
    min-width: 0;
    padding: 2px 6px;
    border: 1px solid var(--color-accent);
    border-radius: 4px;
    background: var(--color-surface-1);
    color: var(--color-text-primary);
    font-size: 12px;
    outline: none;
  }

  .steer-actions {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 2px;
  }

  .steer-icon-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    padding: 0;
    border: none;
    border-radius: 4px;
    background: transparent;
    color: var(--color-text-muted);
    cursor: pointer;
    transition:
      background-color 120ms ease,
      color 120ms ease;
  }

  .steer-icon-btn:hover:not(:disabled) {
    background: var(--color-surface-2);
    color: var(--color-text-primary);
  }

  .steer-icon-btn.accent:hover:not(:disabled) {
    color: var(--color-accent);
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
    gap: 3px;
    height: 22px;
    padding: 0 7px;
    border: none;
    border-radius: 4px;
    background: transparent;
    color: var(--color-accent);
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
    transition: background-color 120ms ease;
  }

  .steer-now-btn:hover:not(:disabled) {
    background: color-mix(in srgb, var(--color-accent) 12%, transparent);
  }

  .steer-now-btn:disabled {
    opacity: 0.5;
    cursor: default;
  }
</style>
