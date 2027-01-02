<script lang="ts">
  import { onMount } from 'svelte';
  import { agentStore } from '$lib/stores/agents.svelte';
  import { wsStore } from '$lib/stores/websocket.svelte';
  import { authStore } from '$lib/stores/auth.svelte';
  import { isDemoMode } from '$lib/demo.svelte';
  import { apiFetch } from '$lib/api.svelte';
  import { apiUrl } from '$lib/utils/api-url';
  import {
    buildCacheFabricLabel,
    buildCacheReceiptLabel,
    buildProviderCacheCards,
  } from '$lib/utils/cache-metrics';
  import {
    buildCacheDiagnosticsNotice,
    normalizeCacheDiagnostics,
    type CacheDiagnostics,
  } from '$lib/utils/cache-diagnostics';
  import {
    buildContextSegments,
    cappedHarnessHint,
    contextCacheStatus,
  } from '$lib/utils/context-segments';

  let {
    onCompact,
    sessionId,
    includeGlobalCacheDiagnostics = true,
    compactDisabled = false,
    compactUnavailableReason,
  }: {
    onCompact?: () => Promise<void>;
    sessionId?: string;
    includeGlobalCacheDiagnostics?: boolean;
    compactDisabled?: boolean;
    compactUnavailableReason?: string;
  } = $props();

  /**
   * The quiet one-line context meter under the chat. Always visible for an
   * open session (never silently absent): known window → segmented bar;
   * unknown window → tokens-used with an explicit "window unknown" label; no
   * data yet → muted awaiting state. Breakdown, estimate notes and cache
   * diagnostics appear on hover or keyboard focus so the chat is never
   * stacked with telemetry rows.
   */
  let contextBarHover = $state(false);
  let compacting = $state(false);
  let cacheDiagnostics = $state<CacheDiagnostics | null>(null);

  let usage = $derived(sessionId === undefined ? wsStore.contextUsage : agentStore.getContextUsage(sessionId));
  let contextSegments = $derived(buildContextSegments(usage));
  let contextCache = $derived(contextCacheStatus(usage));

  let cacheTurnReceipt = $derived.by(() => {
    return buildCacheReceiptLabel({
      readTokens: usage.cachedInputTokens,
      writeTokens: usage.cacheWriteInputTokens,
      costUsd: usage.estimatedCostUsd,
      savingsUsd: usage.cacheSavingsUsd,
    });
  });

  let cacheFabricLabel = $derived.by(() => {
    const diagnostics = cacheDiagnostics;
    if (!diagnostics) return null;
    return buildCacheFabricLabel({
      warmCandidates:
        diagnostics.prompt.warmCandidates + diagnostics.prompt.workspaceWarmCandidates,
      dispatches: diagnostics.prompt.dispatches,
      evidenceHits: diagnostics.evidence.hits,
      evidenceMisses: diagnostics.evidence.misses,
      waits: diagnostics.evidence.waits,
    });
  });

  let cacheLastBust = $derived.by(() => {
    const last = cacheDiagnostics?.recent.at(-1);
    return last?.state === 'cold' && last.reasons.length > 0 ? last.reasons.join(', ') : null;
  });

  let cacheDiagnosticsNotice = $derived.by(() => {
    const diagnostics = cacheDiagnostics;
    return diagnostics ? buildCacheDiagnosticsNotice(diagnostics) : '';
  });

  let cacheProviderScorecard = $derived.by(() =>
    buildProviderCacheCards(cacheDiagnostics?.durable.byProvider, 4),
  );

  function formatTokenCount(n: number): string {
    return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
  }

  async function compactContext() {
    if (!onCompact || compactDisabled || compacting) return;
    compacting = true;
    try {
      await onCompact();
    } finally {
      compacting = false;
    }
  }

  async function refreshCacheDiagnostics() {
    if (!includeGlobalCacheDiagnostics || isDemoMode || !authStore.isAuthenticated) return;
    try {
      const res = await apiFetch(apiUrl('/api/providers/cache-diagnostics'));
      if (!res.ok) return;
      const payload = await res.json();
      cacheDiagnostics = normalizeCacheDiagnostics(payload?.data);
    } catch {
      // Diagnostics are best-effort and must never interrupt the chat surface.
    }
  }

  onMount(() => {
    if (!includeGlobalCacheDiagnostics) return;
    void refreshCacheDiagnostics();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refreshCacheDiagnostics();
    }, 10_000);
    return () => window.clearInterval(timer);
  });
</script>

<div
  class="context-bar shrink-0 px-2 sm:px-4"
  style="container-type: inline-size; padding-top: var(--space-2); padding-bottom: var(--space-2); border-top: 1px solid var(--color-border); background: var(--color-surface-1);"
  role="group"
  onmouseenter={() => (contextBarHover = true)}
  onmouseleave={() => (contextBarHover = false)}
  onfocusin={() => (contextBarHover = true)}
  onfocusout={() => (contextBarHover = false)}
>
  <!-- One quiet line by default: meter, total, and this turn's cache read.
       Breakdown, estimate notes and cache diagnostics appear on hover or
       keyboard focus, so the chat is never stacked with telemetry rows. -->
  <div
    class="context-bar-summary flex min-w-0 items-center gap-2 sm:gap-3"
    role="group"
    aria-label="Context window usage"
  >
    <button
      type="button"
      class="w-[74px] shrink-0 text-left context-bar-label"
      style="font-size: var(--text-xs); color: var(--color-text-muted);"
      title="How much of the model's context window this session is using. The bar splits that total by what fills it. Hover or select to see every part."
      aria-expanded={contextBarHover}
      onclick={() => (contextBarHover = !contextBarHover)}
    >
      Context
    </button>
    <div
      class="relative min-w-8 flex-1 rounded-full overflow-hidden flex context-bar-meter"
      style="height: 6px; background: var(--color-surface-3);"
    >
      {#if !usage.isReliable}
        <div
          class="h-full rounded-full"
          style="width: 100%; background: var(--color-surface-4, var(--color-surface-3)); opacity: 0.5;"
        ></div>
      {:else if contextSegments}
        {#each contextSegments as seg (seg.key)}
          <div
            class="h-full transition-all"
            title="{seg.label}: ~{formatTokenCount(seg.tokens)} tokens. {seg.hint}"
            style="width: {seg.widthPercent}%; transition-duration: var(--duration-slower); background: {seg.color};"
          ></div>
        {/each}
      {:else}
        <div
          class="h-full rounded-full transition-all"
          style="width: {usage
            .percent}%; transition-duration: var(--duration-slower); background: {usage.percent > 85
            ? 'var(--color-error)'
            : usage.percent > 65
              ? 'var(--color-warning)'
              : 'var(--color-accent)'};"
        ></div>
      {/if}
    </div>
    {#if usage.isReliable && usage.max > 0}
      <span
        class="shrink-0 tabular-nums context-bar-value"
        style="font-size: var(--text-xs); color: {!usage.estimated && usage.percent > 85
          ? 'var(--color-error)'
          : 'var(--color-text-muted)'};"
      >
        {#if usage.estimated}
          ~{formatTokenCount(usage.used)} / {formatTokenCount(usage.max)}
          estimate
        {:else}
          {formatTokenCount(usage.used)} / {formatTokenCount(usage.max)}
        {/if}
      </span>
    {:else if usage.used > 0}
      <span
        class="shrink-0 tabular-nums context-bar-value"
        style="font-size: var(--text-xs); color: var(--color-text-muted);"
        title="The selected model's context window size is unknown."
      >
        {#if usage.estimated}
          ~{formatTokenCount(usage.used)} estimate · window not reported yet
        {:else}
          {formatTokenCount(usage.used)} used · window not reported by provider
        {/if}
      </span>
    {:else if usage.reason === 'usage_unknown' && usage.max > 0}
      <span
        class="shrink-0 tabular-nums context-bar-value"
        style="font-size: var(--text-xs); color: var(--color-text-muted);"
        title="Verified {formatTokenCount(usage.max)} window. Usage appears after the provider's first token report."
      >
        {formatTokenCount(usage.max)} window · usage not yet reported
      </span>
    {:else if usage.reason === 'context_unknown'}
      <span
        class="shrink-0 tabular-nums context-bar-value"
        style="font-size: var(--text-xs); color: var(--color-text-muted);"
        title="The selected provider or CLI did not report a verified context-window size for this model."
      >
        usage and model window not reported
      </span>
    {:else}
      <span
        class="shrink-0 context-bar-value"
        style="font-size: var(--text-xs); color: var(--color-text-muted);"
        title="Waiting for the selected provider or CLI to report an authoritative token count. Local character estimates are intentionally not shown as token truth."
      >
        awaiting provider token report
      </span>
    {/if}
    {#if cacheTurnReceipt && !contextBarHover}
      <span
        class="context-bar-receipt hidden min-w-0 truncate tabular-nums sm:inline"
        style="font-size: var(--text-xs); color: var(--color-text-muted); opacity: 0.8;"
        title={cacheTurnReceipt}
      >
        · {cacheTurnReceipt}
      </span>
    {/if}
    {#if onCompact || compactUnavailableReason}
      <button
        type="button"
        class="context-bar-compact shrink-0 rounded-md px-2 py-1 text-xs text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-2)] disabled:opacity-50"
        aria-label="Compact context"
        title={compactUnavailableReason ?? 'Summarize the current context with the selected model'}
        disabled={!!compactUnavailableReason || compactDisabled || compacting}
        onclick={() => void compactContext()}
      >
        {compacting ? 'Compacting…' : 'Compact'}
      </button>
    {/if}
  </div>
  {#if contextSegments && contextBarHover}
    <div class="flex items-center gap-4 flex-wrap" style="padding-top: var(--space-2);">
      {#each contextSegments as seg (seg.key)}
        <span
          class="flex items-center gap-1.5"
          style="font-size: var(--text-xs); color: var(--color-text-muted);"
        >
          <span
            class="rounded-full inline-block"
            style="width: 8px; height: 8px; background: {seg.color};"
          ></span>
          {seg.label}
          <span class="tabular-nums">~{formatTokenCount(seg.tokens)}</span>
        </span>
      {/each}
      {#if !usage.estimated}
        <span style="font-size: var(--text-xs); color: var(--color-text-muted);">
          Free {formatTokenCount(Math.max(0, usage.max - usage.used))}
        </span>
      {/if}
    </div>
  {/if}
  {#if usage.estimated && contextBarHover}
    <div style="padding-top: var(--space-1); font-size: var(--text-xs); color: var(--color-text-muted);">
      {#if usage.carried}
        Estimated from this chat's conversation until the selected model reports usage
      {:else}
        Provider totals may span multiple internal requests · category breakdown is estimated
      {/if}
    </div>
    {#if usage.harnessCapped}
      <div style="padding-top: var(--space-1); font-size: var(--text-xs); color: var(--color-text-muted);">
        {cappedHarnessHint(usage.harnessCap)}
      </div>
    {/if}
  {/if}
  {#if contextCache.label && contextBarHover}
    <div title={contextCache.hint} style="padding-top: var(--space-1); font-size: var(--text-xs); color: var(--color-text-muted);">
      {contextCache.label}
    </div>
  {/if}
  <!-- Cache health sits in its own group under a hairline so the context
       meter stays the one thing read at a glance. The per-turn receipt
       is the only part visible by default; the harness/30d breakdown is
       hover-only, and every part of it is omitted while it reads zero. -->
  {#if contextBarHover && (cacheTurnReceipt || cacheFabricLabel || cacheLastBust || cacheProviderScorecard.length > 0)}
    <div
      class="flex flex-col gap-1"
      style="margin-top: var(--space-2); padding-top: var(--space-2); border-top: 1px solid var(--color-border); font-size: var(--text-xs); color: var(--color-text-muted);"
    >
      {#if cacheTurnReceipt}
        <div class="flex items-baseline gap-3">
          <span class="w-[74px] shrink-0">Cache</span>
          <span class="min-w-0 truncate" title={contextCache.label ? contextCache.hint : cacheTurnReceipt}>
            {cacheTurnReceipt}
          </span>
        </div>
      {/if}
      {#if contextBarHover && (cacheFabricLabel || cacheLastBust)}
        <div class="flex items-baseline gap-3" title={cacheDiagnosticsNotice}>
          <span class="w-[74px] shrink-0">Cache fabric</span>
          <span class="min-w-0 truncate">
            {cacheFabricLabel ?? ''}{#if cacheLastBust}<span class="opacity-60"
                >· last bust: {cacheLastBust}</span
              >{/if}
          </span>
        </div>
      {/if}
      {#if contextBarHover && cacheProviderScorecard.length > 0}
        <div class="flex items-baseline gap-3" title={cacheDiagnosticsNotice}>
          <span class="w-[74px] shrink-0">30d cache</span>
          <div class="flex flex-wrap gap-x-4 gap-y-0.5 min-w-0">
            {#each cacheProviderScorecard as card (card.provider)}
              <span class="flex items-baseline gap-1.5" title={card.tooltip}>
                <span style="color: var(--color-text-secondary);">{card.provider}</span>
                {#if card.hitRateLabel}<span class="tabular-nums">{card.hitRateLabel}</span>{/if}
                {#if card.savingsLabel}<span class="tabular-nums">{card.savingsLabel}</span>{/if}
                {#if card.ttftLabel}<span class="tabular-nums opacity-60">{card.ttftLabel}</span>{/if}
              </span>
            {/each}
          </div>
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
  @container context-bar (max-width: 520px) {
    .context-bar-summary:has(.context-bar-compact) {
      grid-template-columns: minmax(0, 1fr) auto;
    }

    .context-bar-summary:has(.context-bar-compact) .context-bar-meter,
    .context-bar-summary:has(.context-bar-compact) .context-bar-value {
      grid-column: 1;
    }

    .context-bar-summary:has(.context-bar-compact) .context-bar-receipt {
      display: none;
    }

    .context-bar-compact {
      grid-column: 2;
      grid-row: 1 / span 2;
      align-self: center;
    }
  }
</style>
