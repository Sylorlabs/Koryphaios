<script lang="ts">
  import type { ResponseCheckpoint } from '$lib/utils/turn-presentation';
  import {
    formatCheckpointTimestamp,
    formatCheckpointTimestampFull,
  } from '$lib/utils/checkpoint-timestamp';

  interface Props {
    checkpoints: readonly ResponseCheckpoint[];
    activeCheckpointId?: string;
    onSelect: (checkpoint: ResponseCheckpoint) => void;
  }

  let { checkpoints, activeCheckpointId = '', onSelect }: Props = $props();

  let hoveredId = $state<string | null>(null);
  let popoverTopPx = $state(0);
  let railEl = $state<HTMLElement>();

  const hoveredCheckpoint = $derived(
    hoveredId ? checkpoints.find((cp) => cp.id === hoveredId) ?? null : null,
  );

  function showPreviewFor(checkpoint: ResponseCheckpoint, target: HTMLElement) {
    hoveredId = checkpoint.id;
    if (!railEl) return;
    const railRect = railEl.getBoundingClientRect();
    const btnRect = target.getBoundingClientRect();
    const centerY = btnRect.top - railRect.top + btnRect.height / 2;
    popoverTopPx = Math.max(24, Math.min(railRect.height - 24, centerY));
  }

  function clearPreview() {
    hoveredId = null;
  }
</script>

{#if checkpoints.length > 0}
  <nav
    bind:this={railEl}
    class="checkpoint-rail"
    aria-label="Response checkpoints"
    data-testid="response-checkpoint-rail"
    onmouseleave={clearPreview}
  >
    <div class="checkpoint-track">
      {#each checkpoints as checkpoint (checkpoint.id)}
        {@const isActive = checkpoint.id === activeCheckpointId}
        {@const isHovered = checkpoint.id === hoveredId}
        <button
          type="button"
          class="checkpoint-tick-btn"
          class:active={isActive}
          class:hovered={isHovered}
          data-testid="response-checkpoint-tick"
          data-checkpoint-id={checkpoint.id}
          aria-label={`Jump to response ${checkpoint.index}${!checkpoint.timeUnknown && checkpoint.timestamp > 0 ? `, ${formatCheckpointTimestamp(checkpoint.timestamp)}` : ''}: ${checkpoint.preview}`}
          title={!checkpoint.timeUnknown && checkpoint.timestamp > 0
            ? formatCheckpointTimestampFull(checkpoint.timestamp) || undefined
            : undefined}
          aria-current={isActive ? 'location' : undefined}
          onmouseenter={(e) => showPreviewFor(checkpoint, e.currentTarget)}
          onfocus={(e) => showPreviewFor(checkpoint, e.currentTarget)}
          onblur={clearPreview}
          onclick={() => onSelect(checkpoint)}
        >
          <span class="checkpoint-tick" aria-hidden="true"></span>
        </button>
      {/each}
    </div>

    {#if hoveredCheckpoint}
      <div
        class="checkpoint-popover"
        role="tooltip"
        data-testid="response-checkpoint-popover"
        style:top={`${popoverTopPx}px`}
      >
        <div class="checkpoint-popover-header">
          <span class="checkpoint-popover-index">Response #{hoveredCheckpoint.index}</span>
          {#if hoveredCheckpoint.workedLabel}
            <span class="checkpoint-popover-worked">{hoveredCheckpoint.workedLabel}</span>
          {/if}
          {#if !hoveredCheckpoint.timeUnknown && hoveredCheckpoint.timestamp > 0}
            <span
              class="checkpoint-popover-time"
              title={formatCheckpointTimestampFull(hoveredCheckpoint.timestamp) || undefined}
            >
              {formatCheckpointTimestamp(hoveredCheckpoint.timestamp)}
            </span>
          {/if}
        </div>
        {#if hoveredCheckpoint.promptPreview}
          <div class="checkpoint-popover-prompt">{hoveredCheckpoint.promptPreview}</div>
        {/if}
        <div class="checkpoint-popover-preview">{hoveredCheckpoint.preview}</div>
      </div>
    {/if}
  </nav>
{/if}

<style>
  .checkpoint-rail {
    position: absolute;
    left: 6px;
    top: 50%;
    transform: translateY(-50%);
    z-index: 15;
    display: flex;
    align-items: center;
    max-height: calc(100% - 48px);
    pointer-events: auto;
  }

  .checkpoint-track {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    max-height: calc(100vh - 220px);
    overflow-y: auto;
    scrollbar-width: none;
    padding: 6px 4px 6px 2px;
  }

  .checkpoint-track::-webkit-scrollbar {
    display: none;
  }

  .checkpoint-tick-btn {
    display: flex;
    align-items: center;
    justify-content: flex-start;
    width: 22px;
    min-height: 14px;
    padding: 5px 2px;
    border: none;
    background: transparent;
    cursor: pointer;
    flex-shrink: 0;
  }

  .checkpoint-tick-btn:focus-visible {
    outline: 2px solid color-mix(in srgb, var(--color-accent) 75%, transparent);
    outline-offset: 1px;
    border-radius: 4px;
  }

  .checkpoint-tick {
    display: block;
    width: 8px;
    height: 2.5px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--color-text-muted) 42%, transparent);
    transition:
      width 140ms ease,
      height 140ms ease,
      background-color 140ms ease,
      opacity 140ms ease;
  }

  .checkpoint-tick-btn.active .checkpoint-tick {
    width: 14px;
    background: var(--color-accent);
  }

  .checkpoint-tick-btn.hovered .checkpoint-tick,
  .checkpoint-tick-btn:hover .checkpoint-tick,
  .checkpoint-tick-btn:focus-visible .checkpoint-tick {
    width: 16px;
    height: 3px;
    background: var(--color-accent);
  }

  .checkpoint-popover {
    position: absolute;
    left: 28px;
    transform: translateY(-50%);
    width: min(320px, calc(100vw - 64px));
    padding: 8px 10px;
    border-radius: 10px;
    border: 1px solid var(--color-border);
    background: color-mix(in srgb, var(--color-surface-2) 96%, transparent);
    box-shadow: 0 10px 28px rgba(0, 0, 0, 0.32);
    backdrop-filter: blur(10px);
    pointer-events: none;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .checkpoint-popover-header {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px 6px;
    font-size: 10.5px;
    color: var(--color-text-muted);
  }

  .checkpoint-popover-index {
    font-weight: 600;
    color: var(--color-accent);
  }

  .checkpoint-popover-worked {
    padding: 1px 6px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--color-surface-3) 80%, transparent);
    color: var(--color-text-secondary);
    font-size: 10px;
  }

  .checkpoint-popover-time {
    margin-left: auto;
    opacity: 0.8;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    /* Popover is pointer-events:none, but the full-date title tooltip on the
       timestamp should still be reachable on hover. */
    pointer-events: auto;
  }

  .checkpoint-popover-prompt {
    font-size: 11px;
    color: var(--color-text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .checkpoint-popover-preview {
    font-size: 12px;
    line-height: 1.38;
    color: var(--color-text-primary);
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }

  @media (prefers-reduced-motion: reduce) {
    .checkpoint-tick {
      transition: none;
    }
  }
</style>
