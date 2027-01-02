<script lang="ts">
  import {
    FALLBACK_STATUS_META,
    type FallbackStepDisplayStatus,
  } from '$lib/stores/fallback-chain.svelte';

  interface Props {
    status: FallbackStepDisplayStatus;
  }

  let { status }: Props = $props();
  const meta = $derived(FALLBACK_STATUS_META[status] ?? FALLBACK_STATUS_META.model_unverified);
  const color = $derived(
    meta.tone === 'ok'
      ? 'var(--color-success)'
      : meta.tone === 'warning'
        ? 'var(--color-warning)'
        : meta.tone === 'error'
          ? 'var(--color-error)'
          : 'var(--color-text-muted)',
  );
</script>

<span
  class="fallback-status-chip"
  data-status={status}
  data-tone={meta.tone}
  title={meta.explanation}
  style="--chip-color: {color};"
>
  <span class="fallback-status-dot" aria-hidden="true"></span>
  {meta.label}
  <span class="sr-only">: {meta.explanation}</span>
</span>

<style>
  .fallback-status-chip {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    gap: 0.3rem;
    color: var(--color-text-muted);
    font-size: 11px;
    line-height: 1.4;
    white-space: nowrap;
  }
  /* Only a problem colours the words; a healthy step is just its green dot. */
  .fallback-status-chip[data-tone='warning'],
  .fallback-status-chip[data-tone='error'] {
    color: var(--chip-color);
  }
  .fallback-status-dot {
    width: 0.4rem;
    height: 0.4rem;
    border-radius: 999px;
    background: var(--chip-color);
  }
</style>
