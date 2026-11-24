<script module lang="ts">
  import type { FallbackHopReason } from '@koryphaios/shared';

  export interface FallbackHopNoticeDetail {
    fromModel: string;
    toModel: string;
    reason: FallbackHopReason;
    stepIndex: number;
  }

  const REASONS: Record<string, string> = {
    usage_limit: 'Usage limit',
    rate_limit: 'Rate limited',
    provider_error: 'Provider error',
    timeout: 'Timed out',
  };

  /** The fallback detail on a feed row, or null when the row is not a hop notice. */
  export function fallbackHopDetail(metadata: unknown): FallbackHopNoticeDetail | null {
    if (!metadata || typeof metadata !== 'object') return null;
    const fallback = (metadata as { fallback?: unknown }).fallback;
    if (!fallback || typeof fallback !== 'object') return null;
    const detail = fallback as Partial<FallbackHopNoticeDetail>;
    if (typeof detail.fromModel !== 'string' || typeof detail.toModel !== 'string') return null;
    return {
      fromModel: detail.fromModel,
      toModel: detail.toModel,
      reason: (detail.reason ?? 'provider_error') as FallbackHopReason,
      stepIndex: Number.isSafeInteger(detail.stepIndex) ? (detail.stepIndex as number) : 0,
    };
  }
</script>

<script lang="ts">
  import Route from 'lucide-svelte/icons/route';
  import ArrowRight from 'lucide-svelte/icons/arrow-right';

  interface Props {
    detail: FallbackHopNoticeDetail;
    /** The shared notice text, kept for screen readers and copy. */
    text?: string;
  }

  let { detail, text }: Props = $props();
</script>

<div class="fallback-hop-notice" data-testid="fallback-hop-notice" title={text}>
  <Route size={13} class="shrink-0 fallback-hop-icon" />
  <span class="fallback-hop-reason">{REASONS[detail.reason] ?? 'Fallback'}</span>
  <span class="fallback-hop-models">
    <span class="fallback-hop-from">{detail.fromModel}</span>
    <ArrowRight size={12} class="shrink-0" />
    <span class="fallback-hop-to">{detail.toModel}</span>
  </span>
  <span class="fallback-hop-step">fallback {detail.stepIndex + 1}</span>
  {#if text}<span class="sr-only">{text}</span>{/if}
</div>

<style>
  .fallback-hop-notice {
    display: inline-flex;
    max-width: 100%;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.4rem;
    border: 1px solid color-mix(in srgb, var(--color-accent) 28%, var(--color-border));
    border-radius: 999px;
    background: color-mix(in srgb, var(--color-accent) 6%, var(--color-surface-1));
    padding: 0.15rem 0.65rem;
    color: var(--color-text-secondary);
    font-size: 12px;
    line-height: 1.5;
  }
  .fallback-hop-notice :global(.fallback-hop-icon) {
    color: var(--color-accent);
  }
  .fallback-hop-reason {
    color: var(--color-text-primary);
    font-weight: 600;
  }
  .fallback-hop-models {
    display: inline-flex;
    min-width: 0;
    align-items: center;
    gap: 0.3rem;
  }
  .fallback-hop-from {
    color: var(--color-text-muted);
    text-decoration: line-through;
    text-decoration-color: color-mix(in srgb, var(--color-text-muted) 60%, transparent);
  }
  .fallback-hop-to {
    color: var(--color-accent);
    font-weight: 500;
  }
  .fallback-hop-step {
    color: var(--color-text-muted);
    font-size: 11px;
  }
</style>
