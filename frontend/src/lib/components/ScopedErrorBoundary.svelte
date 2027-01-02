<script lang="ts">
  import type { Snippet } from 'svelte';

  let {
    label,
    children,
  }: {
    label: string;
    children: Snippet;
  } = $props();

  // The failed snippet re-renders with surrounding state, so dedupe on the
  // error identity: one caught error logs once. console.error is the error
  // monitor's ingestion path — it forwards only a structural summary.
  const reportedErrors = new WeakSet<object>();

  function reportLaneError(error: unknown): string {
    if (typeof error === 'object' && error !== null) {
      if (reportedErrors.has(error)) return '';
      reportedErrors.add(error);
    }
    try {
      console.error(`Koryphaios ${label} lane failed to render`, error);
    } catch {
      // Reporting must never break the lane it guards.
    }
    return '';
  }
</script>

<svelte:boundary>
  {@render children()}
  {#snippet failed(error, reset)}
    <div class="lane-error" role="alert">
      <span class="sr-only">{reportLaneError(error)}</span>
      <p class="lane-error__title">{label} hit a rendering error</p>
      <p class="lane-error__detail">
        {error instanceof Error ? error.message : String(error)}
      </p>
      <button type="button" onclick={reset}>Retry</button>
    </div>
  {/snippet}
</svelte:boundary>

<style>
  .lane-error {
    display: grid;
    gap: 6px;
    place-content: center;
    height: 100%;
    min-height: 96px;
    padding: 16px;
    color: var(--color-text-primary);
    text-align: center;
  }

  .lane-error__title {
    margin: 0;
    font-size: 13px;
    font-weight: 600;
  }

  .lane-error__detail {
    margin: 0 auto;
    max-width: 52ch;
    color: var(--color-text-secondary);
    font-size: 12px;
    overflow-wrap: anywhere;
  }

  .lane-error button {
    justify-self: center;
    min-height: 32px;
    margin-top: 4px;
    border: 1px solid var(--color-border);
    border-radius: 8px;
    padding: 0 12px;
    background: var(--color-surface-2);
    color: var(--color-text-primary);
    font-size: 12px;
    cursor: pointer;
  }

  .lane-error button:hover {
    background: var(--color-surface-3);
  }
</style>
