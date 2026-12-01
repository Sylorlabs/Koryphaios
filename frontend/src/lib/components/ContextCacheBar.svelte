<script lang="ts">
  import { onMount } from 'svelte';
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

  /**
   * The quiet one-line context meter under the chat. Always visible for an
   * open session (never silently absent): known window → segmented bar;
   * unknown window → tokens-used with an explicit "window unknown" label; no
   * data yet → muted awaiting state. Breakdown, estimate notes and cache
   * diagnostics appear on hover or keyboard focus so the chat is never
   * stacked with telemetry rows.
   */
  let contextBarHover = $state(false);
  let cacheDiagnostics = $state<CacheDiagnostics | null>(null);

  let contextSegments = $derived(buildContextSegments(wsStore.contextUsage));
  let contextCache = $derived(contextCacheStatus(wsStore.contextUsage));

  let cacheTurnReceipt = $derived.by(() => {
    const usage = wsStore.contextUsage;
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

  async function refreshCacheDiagnostics() {
    if (isDemoMode || !authStore.isAuthenticated) return;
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
      {#if !wsStore.contextUsage.isReliable}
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
          style="width: {wsStore.contextUsage
            .percent}%; transition-duration: var(--duration-slower); background: {wsStore
            .contextUsage.percent > 85
            ? 'var(--color-error)'
            : wsStore.contextUsage.percent > 65
              ? 'var(--color-warning)'
              : 'var(--color-accent)'};"
        ></div>
      {/if}
    </div>
    {#if wsStore.contextUsage.isReliable && wsStore.contextUsage.max > 0}
      <span
        class="shrink-0 tabular-nums context-bar-value"
        style="font-size: var(--text-xs); color: {!wsStore.contextUsage.estimated && wsStore.contextUsage.percent > 85
          ? 'var(--color-error)'
          : 'var(--color-text-muted)'};"
      >
        {#if wsStore.contextUsage.estimated}
          ~{formatTokenCount(wsStore.contextUsage.used)} / {formatTokenCount(wsStore.contextUsage.max)}
          estimate
        {:else}
          {formatTokenCount(wsStore.contextUsage.used)} / {formatTokenCount(wsStore.contextUsage.max)}
        {/if}
      </span>
    {:else if wsStore.contextUsage.used > 0}
      <span
        class="shrink-0 tabular-nums context-bar-value"
        style="font-size: var(--text-xs); color: var(--color-text-muted);"
        title={wsStore.contextUsage.estimated
          ? 'The provider reported turn-level usage, but did not establish exact live occupancy or a verified window.'
          : 'The provider reported usage but no verified window size for this model.'}
      >
        {#if wsStore.contextUsage.carried}
          ~{formatTokenCount(wsStore.contextUsage.used)} estimate · window not reported yet
        {:else if wsStore.contextUsage.estimated}
          live context not reported · window unknown
        {:else}
          {formatTokenCount(wsStore.contextUsage.used)} used · window not reported by provider
        {/if}
      </span>
    {:else if wsStore.contextUsage.reason === 'usage_unknown' && wsStore.contextUsage.max > 0}
      <span
        class="shrink-0 tabular-nums context-bar-value"
        style="font-size: var(--text-xs); color: var(--color-text-muted);"
        title="Verified {formatTokenCount(wsStore.contextUsage.max)} window. Usage appears after the provider's first token report."
      >
        {formatTokenCount(wsStore.contextUsage.max)} window · usage not yet reported
      </span>
    {:else if wsStore.contextUsage.reason === 'context_unknown'}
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
        class="hidden min-w-0 truncate tabular-nums sm:inline"
        style="font-size: var(--text-xs); color: var(--color-text-muted); opacity: 0.8;"
        title={cacheTurnReceipt}
      >
        · {cacheTurnReceipt}
      </span>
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
      {#if !wsStore.contextUsage.estimated}
        <span style="font-size: var(--text-xs); color: var(--color-text-muted);">
          Free {formatTokenCount(Math.max(0, wsStore.contextUsage.max - wsStore.contextUsage.used))}
        </span>
      {/if}
    </div>
  {/if}
  {#if wsStore.contextUsage.estimated && contextBarHover}
    <div style="padding-top: var(--space-1); font-size: var(--text-xs); color: var(--color-text-muted);">
      {#if wsStore.contextUsage.carried}
        Last known context for this chat · replaced by the selected model's first report
      {:else}
        Provider totals may span multiple internal requests · category breakdown is estimated
      {/if}
    </div>
    {#if wsStore.contextUsage.harnessCapped}
      <div style="padding-top: var(--space-1); font-size: var(--text-xs); color: var(--color-text-muted);">
        {cappedHarnessHint(wsStore.contextUsage.harnessCap)}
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
