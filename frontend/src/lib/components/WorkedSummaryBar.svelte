<script lang="ts">
  import ChevronRight from 'lucide-svelte/icons/chevron-right';
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import { requestExpandAnchor } from '$lib/utils/expand-anchor';
  import type { WorkedSummaryRow } from '$lib/utils/turn-presentation';

  interface Props {
    row: WorkedSummaryRow;
    onToggle: () => void;
  }

  let { row, onToggle }: Props = $props();
  let buttonEl = $state<HTMLButtonElement>();

  function handleClick() {
    if (!row.expanded && buttonEl) {
      requestExpandAnchor(buttonEl);
    }
    onToggle();
  }
</script>

<div class="worked-summary-row" data-testid="worked-summary-row" data-turn-key={row.turnKey}>
  <span class="worked-rule" aria-hidden="true"></span>
  <button
    bind:this={buttonEl}
    type="button"
    class="worked-toggle"
    class:expanded={row.expanded}
    aria-expanded={row.expanded}
    onclick={handleClick}
  >
    <span class="worked-chevron" aria-hidden="true">
      {#if row.expanded}
        <ChevronDown size={13} />
      {:else}
        <ChevronRight size={13} />
      {/if}
    </span>
    <span class="worked-label">{row.summaryText}</span>
    {#if row.detailText}
      <span class="worked-sep" aria-hidden="true">·</span>
      <span class="worked-detail">{row.detailText}</span>
    {/if}
  </button>
  <span class="worked-rule" aria-hidden="true"></span>
</div>

<style>
  .worked-summary-row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 4px 0 2px;
    user-select: none;
  }

  .worked-rule {
    flex: 1 1 0%;
    height: 1px;
    background: color-mix(in srgb, var(--color-border) 72%, transparent);
    min-width: 16px;
  }

  .worked-toggle {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    border-radius: 999px;
    border: 1px solid color-mix(in srgb, var(--color-border) 75%, transparent);
    background: color-mix(in srgb, var(--color-surface-1) 82%, transparent);
    color: var(--color-text-muted);
    font-size: 11.5px;
    line-height: 1.2;
    cursor: pointer;
    transition:
      color 140ms ease,
      border-color 140ms ease,
      background-color 140ms ease;
    max-width: min(100%, 420px);
  }

  .worked-toggle:hover,
  .worked-toggle.expanded {
    color: var(--color-text-secondary);
    border-color: color-mix(in srgb, var(--color-accent) 38%, var(--color-border));
    background: var(--color-surface-2);
  }

  .worked-toggle:focus-visible {
    outline: 2px solid color-mix(in srgb, var(--color-accent) 70%, transparent);
    outline-offset: 2px;
  }

  .worked-chevron {
    display: inline-flex;
    align-items: center;
    flex-shrink: 0;
    opacity: 0.8;
  }

  .worked-label {
    font-weight: 500;
    white-space: nowrap;
  }

  .worked-sep {
    opacity: 0.45;
    flex-shrink: 0;
  }

  .worked-detail {
    opacity: 0.72;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  @media (prefers-reduced-motion: reduce) {
    .worked-toggle {
      transition: none;
    }
  }
</style>
