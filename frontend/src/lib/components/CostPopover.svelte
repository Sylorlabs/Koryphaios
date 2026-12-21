<script lang="ts">
  /**
   * Header usage/cost popover: this chat's spend, the last 24 h and 30 days
   * per provider and model, spend-cap progress, and subscription quota states
   * with their freshness. Reads only existing billing routes and loads when
   * opened, never on mount.
   */
  import CircleDollarSign from 'lucide-svelte/icons/circle-dollar-sign';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import ChevronRight from 'lucide-svelte/icons/chevron-right';
  import { apiFetch, parseJsonResponse } from '$lib/api.svelte';
  import { apiUrl } from '$lib/utils/api-url';
  import { formatAgo } from '$lib/utils/relative-time';
  import { formatModelDisplayName } from '$lib/utils/model-picker-options';
  import {
    buildCostOverview,
    describeQuota,
    describeRateLimit,
    formatCents,
    formatSpend,
    type CostOverview,
    type SpendBlock,
  } from '$lib/utils/cost-overview';

  interface Props {
    sessionId?: string | null;
    onOpenBilling?: () => void;
  }

  let { sessionId = null, onOpenBilling }: Props = $props();

  type WindowKey = 'session' | 'last24h' | 'last30d';

  let open = $state(false);
  let loading = $state(false);
  let error = $state<string | null>(null);
  let overview = $state<CostOverview | null>(null);
  let loadedAt = $state<number | null>(null);
  let breakdown = $state<WindowKey>('session');
  let root = $state<HTMLDivElement>();
  let revision = 0;

  async function getJson(path: string): Promise<unknown> {
    const res = await apiFetch(apiUrl(path), {}, 20_000);
    const body = await parseJsonResponse<Record<string, unknown>>(res);
    if (!res.ok || body.ok === false) throw new Error(String(body.error ?? `${path} failed (${res.status})`));
    return body;
  }

  async function load(refresh = false) {
    const current = ++revision;
    loading = true;
    error = null;
    const sid = sessionId;
    const [session, summary, live, caps] = await Promise.allSettled([
      sid ? getJson(`/api/billing/session/${encodeURIComponent(sid)}`) : Promise.resolve(null),
      getJson('/api/billing/summary'),
      getJson(`/api/billing/live${refresh ? '?refresh=1' : ''}`),
      getJson('/api/spend-caps/status'),
    ]);
    if (current !== revision) return;
    const value = (r: PromiseSettledResult<unknown>) => (r.status === 'fulfilled' ? r.value : undefined);
    overview = buildCostOverview({
      sessionSummary: (value(session) as { summary?: unknown } | null | undefined)?.summary,
      billingSummary: value(summary),
      billingLive: value(live),
      capsStatus: value(caps),
    });
    const failed = [session, summary, live, caps].filter((r) => r.status === 'rejected').length;
    error = failed === 4 ? 'Billing data is unavailable right now.' : failed > 0 ? 'Some billing sources did not answer.' : null;
    loadedAt = Date.now();
    loading = false;
  }

  function toggle() {
    open = !open;
    if (open) {
      breakdown = sessionId ? 'session' : 'last24h';
      void load(false);
    }
  }

  $effect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (root && !root.contains(event.target as Node)) open = false;
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') open = false;
    };
    document.addEventListener('pointerdown', onPointer, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onPointer, true);
      document.removeEventListener('keydown', onKey);
    };
  });

  const windows = $derived<Array<{ key: WindowKey; label: string; block: SpendBlock | null }>>(
    overview
      ? [
          ...(sessionId ? [{ key: 'session' as const, label: 'This chat', block: overview.session }] : []),
          { key: 'last24h', label: 'Last 24 h', block: overview.last24h },
          { key: 'last30d', label: 'Last 30 days', block: overview.last30d },
        ]
      : [],
  );
  const selected = $derived(windows.find((w) => w.key === breakdown)?.block ?? null);

  function spendLabel(block: SpendBlock | null): string {
    if (!block) return 'unavailable';
    if (!block.hasUsage) return '$0';
    return formatSpend(block);
  }

  function toneColor(tone: 'ok' | 'warning' | 'over'): string {
    return tone === 'over' ? 'var(--color-error)' : tone === 'warning' ? 'var(--color-warning)' : 'var(--color-accent)';
  }
</script>

<div class="relative" bind:this={root} data-tauri-drag-region="false">
  <button
    type="button"
    class="flex items-center gap-1.5 rounded-lg px-2 py-2 transition-colors hover:bg-[var(--color-surface-2)] xl:px-3"
    style="color: {open ? 'var(--color-accent)' : 'var(--color-text-secondary)'};"
    aria-haspopup="dialog"
    aria-expanded={open}
    aria-label="Usage and cost"
    title="Usage and cost"
    onclick={toggle}
    data-tauri-drag-region="false"
  >
    <CircleDollarSign size={14} />
    <span class="titlebar-wide-label text-xs font-medium">Usage</span>
  </button>

  {#if open}
    <div
      class="cost-popover absolute right-0 top-full z-50 mt-1.5 w-[min(24rem,calc(100vw-2rem))] overflow-hidden rounded-xl border shadow-2xl"
      role="dialog"
      aria-label="Usage and cost"
      data-testid="cost-popover"
    >
      <div class="flex items-center justify-between border-b border-[var(--color-border)] px-3 py-2">
        <span class="text-xs font-semibold text-[var(--color-text-primary)]">Usage and cost</span>
        <div class="flex items-center gap-2">
          {#if loadedAt}
            <span class="text-[11px] text-[var(--color-text-muted)]">{formatAgo(loadedAt)}</span>
          {/if}
          <button
            type="button"
            class="rounded-md p-1 text-[var(--color-text-muted)] hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text-primary)]"
            aria-label="Refresh usage"
            disabled={loading}
            onclick={() => void load(true)}
          >
            <RefreshCw size={12} class={loading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      <div class="max-h-[70vh] space-y-3 overflow-y-auto p-3">
        {#if error}
          <p class="text-[11px] text-[var(--color-warning)]" role="status">{error}</p>
        {/if}
        {#if !overview}
          <p class="text-xs text-[var(--color-text-muted)]">Loading usage…</p>
        {:else}
          <div class="grid gap-1.5" style="grid-template-columns: repeat({windows.length}, minmax(0, 1fr));" role="tablist" aria-label="Spend window">
            {#each windows as w (w.key)}
              <button
                type="button"
                role="tab"
                aria-selected={breakdown === w.key}
                class="spend-tile"
                class:active={breakdown === w.key}
                onclick={() => (breakdown = w.key)}
                data-testid={`spend-${w.key}`}
              >
                <span class="block text-[11px] text-[var(--color-text-muted)]">{w.label}</span>
                <span class="block text-sm font-semibold text-[var(--color-text-primary)]">{spendLabel(w.block)}</span>
              </button>
            {/each}
          </div>

          <section aria-label="Spend by provider and model">
            {#if !selected}
              <p class="text-[11px] text-[var(--color-text-muted)]">No data for this window.</p>
            {:else if selected.providers.length === 0}
              <p class="text-[11px] text-[var(--color-text-muted)]">No usage recorded.</p>
            {:else}
              <ul class="space-y-1.5" data-testid="spend-breakdown">
                {#each selected.providers as provider (provider.name)}
                  <li>
                    <div class="flex items-baseline justify-between gap-2 text-xs">
                      <span class="truncate font-medium text-[var(--color-text-primary)]">{provider.name}</span>
                      <span class="shrink-0 text-[var(--color-text-secondary)]"
                        >{formatSpend({ totalUsd: provider.spendUsd, pricingIncomplete: provider.pricingIncomplete, subscription: provider.subscription })}</span
                      >
                    </div>
                    {#each provider.models.slice(0, 5) as model (model.model)}
                      <div class="flex items-baseline justify-between gap-2 pl-3 text-[11px] text-[var(--color-text-muted)]">
                        <span class="truncate"
                          >{formatModelDisplayName(model.model, {
                            provider: provider.name,
                            displayName: (model as { displayName?: string }).displayName,
                          })}</span
                        >
                        <span class="shrink-0"
                          >{formatSpend({ totalUsd: model.spendUsd, pricingIncomplete: model.pricingIncomplete, subscription: model.subscription })}</span
                        >
                      </div>
                    {/each}
                  </li>
                {/each}
              </ul>
              {#if selected.pricingIncomplete}
                <p class="mt-1.5 text-[11px] text-[var(--color-text-muted)]">
                  “+” means some usage had no known price and is not included.
                </p>
              {/if}
            {/if}
          </section>

          <section class="border-t border-[var(--color-border)] pt-2.5" aria-label="Spend caps">
            <h4 class="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">Spend caps</h4>
            {#if overview.caps.rows.length === 0}
              <p class="text-[11px] text-[var(--color-text-muted)]">No spend cap is set.</p>
            {:else}
              {#if !overview.caps.enabled}
                <p class="mb-1 text-[11px] text-[var(--color-text-muted)]">Limits are saved but not enforced.</p>
              {/if}
              {#each overview.caps.rows as cap (cap.key)}
                <div class="mb-1.5" data-testid={`cap-${cap.key}`}>
                  <div class="flex justify-between text-[11px]">
                    <span class="text-[var(--color-text-secondary)]">{cap.label}</span>
                    <span class="text-[var(--color-text-muted)]">{formatCents(cap.spentCents)} of {formatCents(cap.limitCents)}</span>
                  </div>
                  <div
                    class="mt-1 h-1.5 overflow-hidden rounded-full bg-[var(--color-surface-3)]"
                    role="progressbar"
                    aria-label={cap.label}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={Math.min(100, Math.round(cap.percent))}
                  >
                    <div class="h-full rounded-full" style="width: {Math.min(100, cap.percent)}%; background: {toneColor(cap.tone)};"></div>
                  </div>
                </div>
              {/each}
            {/if}
            {#if overview.caps.perRequestCents}
              <p class="text-[11px] text-[var(--color-text-muted)]">Per request: up to {formatCents(overview.caps.perRequestCents)}</p>
            {/if}
          </section>

          <section class="border-t border-[var(--color-border)] pt-2.5" aria-label="Subscription quotas">
            <h4 class="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">Subscriptions</h4>
            {#if overview.quotas.length === 0 && overview.rateLimits.length === 0}
              <p class="text-[11px] text-[var(--color-text-muted)]">No subscription quota has been reported.</p>
            {/if}
            <ul class="space-y-1">
              {#each overview.quotas as quota (quota.key)}
                <li class="text-[11px] text-[var(--color-text-secondary)]" data-testid="quota-row">
                  {describeQuota(quota)} · {quota.updatedAt ? formatAgo(quota.updatedAt) : 'freshness unknown'}
                </li>
              {/each}
              {#each overview.rateLimits as limit (limit.provider + (limit.window ?? ''))}
                <li class="text-[11px] text-[var(--color-text-secondary)]" data-testid="rate-limit-row">
                  {describeRateLimit(limit)} · {formatAgo(limit.updatedAt)}
                </li>
              {/each}
            </ul>
          </section>
        {/if}
      </div>

      {#if onOpenBilling}
        <button
          type="button"
          class="flex w-full items-center justify-between border-t border-[var(--color-border)] px-3 py-2 text-xs text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-3)]"
          onclick={() => {
            open = false;
            onOpenBilling?.();
          }}
        >
          Open billing settings
          <ChevronRight size={12} />
        </button>
      {/if}
    </div>
  {/if}
</div>

<style>
  .cost-popover {
    background: var(--color-surface-2);
    border-color: var(--color-border);
  }
  .spend-tile {
    border: 1px solid var(--color-border);
    border-radius: 0.6rem;
    background: var(--color-surface-1);
    padding: 0.4rem 0.5rem;
    text-align: left;
    transition: border-color 150ms ease-out;
  }
  .spend-tile:hover {
    border-color: color-mix(in srgb, var(--color-accent) 40%, var(--color-border));
  }
  .spend-tile.active {
    border-color: var(--color-accent);
  }
</style>
