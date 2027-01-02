<script lang="ts">
  import type { Snippet } from 'svelte';

  /**
   * One setting: plain-language label and one-line description on the left,
   * its control on the right (stacked on narrow widths). `children` renders the
   * control; `below` renders optional follow-up content (callouts, sub-rules).
   */
  interface Props {
    label: string;
    description?: string;
    id?: string;
    /** Put the control under the text instead of beside it (wide controls). */
    stacked?: boolean;
    children: Snippet;
    below?: Snippet;
  }

  let { label, description, id, stacked = false, children, below }: Props = $props();
</script>

<div class="setting-row" class:stacked {id}>
  <div class="setting-row-main">
    <div class="setting-row-text">
      <div class="setting-row-label">{label}</div>
      {#if description}
        <p class="setting-row-description">{description}</p>
      {/if}
    </div>
    <div class="setting-row-control">
      {@render children()}
    </div>
  </div>
  {#if below}
    <div class="setting-row-below">{@render below()}</div>
  {/if}
</div>

<style>
  .setting-row {
    container-type: inline-size;
    padding: 0.7rem 1.25rem;
  }
  .setting-row + :global(.setting-row) {
    border-top: 1px solid var(--color-border);
  }
  .setting-row-main {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 0.5rem;
    align-items: center;
  }
  @container (min-width: 37rem) {
    .setting-row:not(.stacked) .setting-row-main {
      grid-template-columns: minmax(0, 1fr) fit-content(48%);
      gap: 1.5rem;
    }
    .setting-row:not(.stacked) .setting-row-control {
      max-width: min(30rem, 48cqi);
      justify-self: end;
    }
  }
  .setting-row-label {
    font-size: 13px;
    font-weight: 600;
    color: var(--color-text-primary);
  }
  .setting-row-description {
    margin: 0.2rem 0 0;
    max-width: 85ch;
    font-size: 11.5px;
    line-height: 1.5;
    color: var(--color-text-muted);
  }
  .setting-row-control {
    min-width: 0;
    max-width: 100%;
    justify-self: start;
  }
  .setting-row-control :global(.w-40),
  .setting-row-control :global(.w-44),
  .setting-row-control :global(.w-48),
  .setting-row-control :global(.w-64) {
    max-width: 100%;
  }
  .stacked .setting-row-control {
    width: 100%;
  }
  .setting-row-below:not(:empty) {
    margin-block-start: 0.75rem;
  }
  @media (max-width: 640px) {
    .setting-row {
      padding-inline: 0.875rem;
    }
  }
</style>
