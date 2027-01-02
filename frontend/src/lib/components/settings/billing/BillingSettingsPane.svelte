<script lang="ts">
  /**
   * Billing & usage settings pane: the UsageAnalyticsDashboard, subscription
   * balances, per-provider usage details and the image/voice API usage panel
   * with CSV export. All fetch/format state lives in `billingPane`.
   */
  import { onDestroy, untrack } from 'svelte';
  import { providersStore } from '$lib/stores/providers.svelte';
  import { settingsShell } from '../settings-shell-state.svelte';
  import { billingPane } from './billing-pane-state.svelte';
  import ProviderMemory from './ProviderMemory.svelte';
  import UsageModelDisclosure from './UsageModelDisclosure.svelte';
  import UsageAnalyticsDashboard from '../UsageAnalyticsDashboard.svelte';
  import ProviderIcon from '../../icons/ProviderIcon.svelte';
  import FreebuffBalance from '../../FreebuffBalance.svelte';
  import { formatModelDisplayName } from '$lib/utils/model-picker-options';

  const { getProviderDisplayLabel } = providersStore;
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import Download from 'lucide-svelte/icons/download';
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import AlertTriangle from 'lucide-svelte/icons/alert-triangle';
  import KorySelect from '../../KorySelect.svelte';
  import Search from 'lucide-svelte/icons/search';
  import Check from 'lucide-svelte/icons/check';
  import Plus from 'lucide-svelte/icons/plus';
  import Clock3 from 'lucide-svelte/icons/clock-3';
  import SettingsSwitch from '../../SettingsSwitch.svelte';
  import Copy from 'lucide-svelte/icons/copy';
  import Save from 'lucide-svelte/icons/save';
  import Cpu from 'lucide-svelte/icons/cpu';
  import Server from 'lucide-svelte/icons/server';
  import X from 'lucide-svelte/icons/x';

  interface Props {
    open: boolean;
    active: boolean;
  }

  let { open, active }: Props = $props();

  // Refresh every time the user visits the Billing pane (not only on the very
  // first load in an app session). Existing data stays visible while refreshing,
  // and live probes are forced when the last read is older than 60 seconds.
  let wasBillingVisible = false;
  let lastExclusions = '';
  $effect(() => {
    const visible = open && active;
    const exclusions = billingPane.billingExcludedProviders.join(',');
    if (
      visible &&
      lastExclusions !== exclusions &&
      (wasBillingVisible || billingPane.billingCredits)
    ) {
      untrack(() => void billingPane.loadBillingCredits());
    }
    if (visible) lastExclusions = exclusions;
    if (visible && !wasBillingVisible) {
      billingPane.onBillingPaneVisit();
      if (!billingPane.apiUsageLoading) {
        void billingPane.loadApiUsage();
      }
    }
    wasBillingVisible = visible;
  });

  $effect(() => {
    // While this pane is open, keep its figures current. Every read is
    // non-forced: local ledger reads are cheap and backend 60s TTLs refresh
    // provider quotas and balances once per minute without spamming providers.
    if (open && active) return billingPane.startBillingAutoRefresh();
  });

  onDestroy(() => {
    // Closing the drawer invalidates the panel so reopening shows fresh counts.
    billingPane.apiUsage = null;
    if (billingPane.billingRefreshTimer) clearTimeout(billingPane.billingRefreshTimer);
  });
</script>

        <!-- Billing Tab -->
        <div
          class={active
            ? 'flex-1 min-h-0 overflow-y-auto overflow-x-hidden w-full'
            : 'hidden'}
        >
          <UsageAnalyticsDashboard
            billingCredits={billingPane.billingCredits}
            billingLoading={billingPane.billingSummaryLoading}
            showSubscriptionApiEquivalent={billingPane.showSubscriptionApiEquivalent}
            bind:selectedEnvironment={billingPane.settingsEnvironmentScope}
            bind:viewMode={billingPane.billingViewMode}
            getProviderDisplayLabel={providersStore.getProviderDisplayLabel}
            onRefresh={() => {
              billingPane.loadBillingCredits(true);
              void billingPane.loadApiUsage();
            }}
            onOpenSafetyLimits={() => settingsShell.selectTab('experimental')}
            onRangeChange={(range) => {
              void billingPane.setBillingDateRange(range);
            }}
          />

          <div class="mx-auto w-full max-w-[1144px] min-w-0 space-y-8 px-3 sm:px-5 lg:px-8 pb-10 pt-5">
            {#if billingPane.billingError}
              <div
                class="p-4 rounded-xl border text-xs"
                style="border-color: var(--color-error); color: var(--color-error); background: var(--color-error-bg);"
              >
                Billing data unavailable: {billingPane.billingError}
                <button
                  type="button"
                  class="ml-2 underline"
                  onclick={() => billingPane.loadBillingCredits(true)}>Retry</button
                >
              </div>
            {/if}
            {#snippet apiUsagePanel()}
              <div
                class="billing-panel space-y-4 rounded-2xl border border-[var(--color-border)] bg-[var(--color-surface-2)] p-5"
              >
                <div class="flex items-start justify-between gap-4">
                  <div>
                    <h4 class="text-xs font-medium text-[var(--color-text-secondary)]">
                      Image &amp; voice API usage
                    </h4>
                    <p class="mt-1 text-[11px] text-[var(--color-text-muted)]">
                      Estimated cost from this app's image and voice calls. Estimates only. This is
                      not a bill. Entries older than 90 days are pruned.
                    </p>
                  </div>
                  <div class="flex gap-2">
                    <button
                      type="button"
                      class="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-[var(--color-border)] px-2.5 py-1.5 text-[11px] font-semibold text-[var(--color-text-secondary)] transition-colors hover:border-[var(--color-accent)]/50 hover:text-[var(--color-text-primary)]"
                      onclick={() => void billingPane.loadApiUsage()}
                    >
                      <RefreshCw size={12} class={billingPane.apiUsageLoading ? 'animate-spin' : ''} />
                      Refresh
                    </button>
                    <button
                      type="button"
                      class="inline-flex min-h-8 items-center gap-1.5 rounded-lg border border-[var(--color-border)] px-2.5 py-1.5 text-[11px] font-semibold text-[var(--color-text-secondary)] transition-colors hover:border-[var(--color-accent)]/50 hover:text-[var(--color-text-primary)]"
                      onclick={() => void billingPane.exportUsageCsv()}
                    >
                      <Download size={12} /> CSV
                    </button>
                  </div>
                </div>
                {#if billingPane.apiUsageError}
                  <div
                    class="p-3 rounded-xl border text-xs"
                    style="border-color: var(--color-error); color: var(--color-error); background: var(--color-error-bg);"
                  >
                    Usage data unavailable: {billingPane.apiUsageError}
                    <button type="button" class="ml-2 underline" onclick={() => void billingPane.loadApiUsage()}
                      >Retry</button
                    >
                  </div>
                {:else if billingPane.apiUsage}
                  <div class="flex flex-wrap gap-4 text-xs">
                    <span class="text-[var(--color-text-secondary)]">
                      Total calls <span class="font-bold text-[var(--color-text-primary)]"
                        >{billingPane.apiUsage.totals.totalCount}</span
                      >
                    </span>
                    <span class="text-[var(--color-text-secondary)]">
                      Images <span class="font-bold text-[var(--color-text-primary)]"
                        >{billingPane.apiUsage.totals.byKind.image ?? 0}</span
                      >
                    </span>
                    <span class="text-[var(--color-text-secondary)]">
                      Speech <span class="font-bold text-[var(--color-text-primary)]"
                        >{billingPane.apiUsage.totals.byKind.tts ?? 0}</span
                      >
                    </span>
                    <span class="text-[var(--color-text-secondary)]">
                      Transcribe <span class="font-bold text-[var(--color-text-primary)]"
                        >{billingPane.apiUsage.totals.byKind.stt ?? 0}</span
                      >
                    </span>
                    <span class="text-[var(--color-text-secondary)]">
                      Estimated
                      <span class="font-bold text-[var(--color-text-primary)]">
                        {billingPane.apiUsage.totals.estimatedCostUsd !== undefined
                          ? `$${billingPane.apiUsage.totals.estimatedCostUsd.toFixed(4)}`
                          : 'Not available'}
                      </span>
                    </span>
                  </div>
                  {#if billingPane.apiUsage.entries.length > 0}
                    <div
                      class="divide-y divide-[var(--color-border)] rounded-xl border border-[var(--color-border)]"
                    >
                      {#each billingPane.apiUsage.entries.slice(0, 10) as entry (entry.id)}
                        <div class="flex items-center justify-between gap-3 px-3 py-2 text-[11px]">
                          <div class="min-w-0">
                            <span class="font-semibold text-[var(--color-text-primary)]"
                              >{billingPane.formatApiUsageKind(entry.kind)}</span
                            >
                            <span class="text-[var(--color-text-muted)]">
                              · {entry.provider} · {formatModelDisplayName(entry.model, {
                                provider: entry.provider,
                              })}{entry.detail
                                ? ` · ${entry.detail}`
                                : ''}</span
                            >
                          </div>
                          <div
                            class="flex shrink-0 items-center gap-3 text-[var(--color-text-muted)]"
                          >
                            <span>{new Date(entry.ts).toLocaleString()}</span>
                            <span
                              class="w-14 text-right font-semibold text-[var(--color-text-primary)]"
                            >
                              {entry.estimatedCostUsd !== undefined
                                ? `$${entry.estimatedCostUsd.toFixed(4)}`
                                : 'Not available'}
                            </span>
                          </div>
                        </div>
                      {/each}
                    </div>
                  {:else}
                    <p class="text-[11px] text-[var(--color-text-muted)]">
                      No image or voice API calls recorded yet.
                    </p>
                  {/if}
                {:else}
                  <div class="h-16 rounded-xl bg-[var(--color-surface-3)] animate-pulse"></div>
                {/if}
              </div>
            {/snippet}
            {@render apiUsagePanel()}
            {#if billingPane.billingCredits?.refreshing}
              <div
                class="flex items-center gap-2 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-2)] px-4 py-3 text-xs text-[var(--color-text-secondary)]"
                role="status"
              >
                <RefreshCw size={13} class="animate-spin text-[var(--color-accent)]" />
                Updating subscription usage and provider balances in the background. Recorded API usage
                remains available while this finishes.
              </div>
            {/if}
            {#if billingPane.billingLiveError && !billingPane.billingLiveLoading}
              <div
                class="p-4 rounded-xl border text-xs"
                style="border-color: var(--color-error); color: var(--color-error); background: var(--color-error-bg);"
              >
                Live billing data unavailable: {billingPane.billingLiveError}
                <button
                  type="button"
                  class="ml-2 underline"
                  onclick={() => billingPane.loadBillingCredits(true)}>Retry</button
                >
              </div>
            {/if}
            <!-- CLI subscriptions: account-separated local usage + quota burn -->
            {#if billingPane.subscriptionGroups().length}
              <div class="space-y-4">
                <div class="ml-1 flex flex-wrap items-end justify-between gap-3">
                  <div>
                    <h3 class="text-sm font-bold text-[var(--color-text-primary)]">
                      CLI subscriptions
                    </h3>
                    <p class="mt-1 text-[11px] text-[var(--color-text-muted)]">
                      Choose one account per provider. Token history, quota, and credits stay scoped to the selected account.
                    </p>
                  </div>
                </div>
                <div class="grid grid-cols-1 xl:grid-cols-2 gap-5 items-start">
                  {#each billingPane.subscriptionGroups() as group (group.provider)}
                    {@const cli = group.selected}
                    <div
                      class="billing-panel min-w-0 space-y-4 rounded-2xl border border-[var(--color-border)] bg-[var(--color-surface-2)] p-5"
                    >
                      <div class="flex flex-wrap items-start justify-between gap-3">
                        <div class="flex min-w-0 flex-wrap items-center gap-3">
                          <div
                            class="w-8 h-8 rounded-lg bg-[var(--color-surface-3)] flex items-center justify-center p-1.5"
                          >
                            <ProviderIcon provider={cli.provider} size={20} class="w-full h-full" />
                          </div>
                          <div>
                            <div class="text-sm font-semibold">
                              {getProviderDisplayLabel(cli.provider)}
                            </div>
                            {#if cli.accountEmail || cli.accountLabel}
                              <div class="text-[11px] text-[var(--color-text-muted)]">
                                {cli.accountEmail || cli.accountLabel || 'CLI profile'}
                              </div>
                            {/if}
                          </div>
                          {#if cli.planType}
                            <span
                              class="px-2 py-0.5 rounded-full text-xs font-medium bg-[var(--color-surface-3)] text-[var(--color-text-secondary)]"
                              >{cli.planType}</span
                            >
                          {/if}
                          {#if billingPane.showSubscriptionApiEquivalent && cli.apiProviderName}
                            <span
                              class="px-2 py-0.5 rounded-full text-xs font-medium bg-[var(--color-accent)]/10 text-[var(--color-accent)]"
                              title="Reference API for comparing subscription costs"
                              >API comparison · {cli.apiProviderName}</span
                            >
                          {/if}
                        </div>
                        <div
                          class="flex min-w-0 flex-col items-start gap-0.5 break-words text-[11px] text-[var(--color-text-muted)] sm:items-end"
                        >
                          {#if cli.usageSource}
                            <span
                              >{cli.usageSource === 'codex-app-server'
                                ? 'Tokens: live Codex account data'
                                : cli.usageSource === 'kory-provider-events'
                                    ? 'Tokens: Freebuff request logs'
                                    : 'Tokens: local Koryphaios history'}</span
                            >
                          {:else}
                            <span title="No metered token activity recorded for this account yet"
                              >Tokens: usage not reported</span
                            >
                          {/if}
                          {#if cli.quotaSource === 'live-cli-account'}
                            <span
                              class="font-medium text-[var(--color-success)]"
                              title="Current account quota reported by the provider's own account API. It is not estimated from local token history"
                              >Limits: live {providersStore.getProviderDisplayLabel(
                                cli.provider,
                              )} account</span
                            >
                          {/if}
                          {#if cli.updatedAt}
                            <span
                              class="text-[10px] tabular-nums text-[var(--color-text-muted)]/80"
                              title="When this subscription report was last refreshed"
                            >
                              {billingPane.formatProbeAge(cli.updatedAt)}
                            </span>
                          {/if}
                        </div>
                      </div>

                      {#if group.accounts.length > 1}
                        <KorySelect label={`${getProviderDisplayLabel(group.provider)} subscription account`}
                          value={billingPane.subscriptionTrendKey(cli)}
                          options={group.accounts.map(account => ({
                            value: billingPane.subscriptionTrendKey(account),
                            label: account.accountLabel || account.accountEmail || 'CLI profile (unattributed account)',
                            description: account.accountEmail || account.accountId || 'Provider-level report'
                          }))}
                          onchange={key => billingPane.selectSubscriptionAccount(group.provider, key)} />
                      {/if}
                      {#if cli.connectionState && cli.connectionState !== 'connected'}
                        <p class="text-[11px] text-[var(--color-text-muted)]">
                          {cli.connectionState === 'failed' ? 'Connection failed' : 'Detected · not confirmed connected'}. Any recorded history is not a live balance.
                        </p>
                      {/if}
                      {#if ['stale','error'].includes(billingPane.billingCredits?.sourceHealth?.cliUsage?.status ?? '') || (billingPane.billingCredits?.sourceHealth?.cliUsage?.lastFailureAt ?? 0) > (billingPane.billingCredits?.sourceHealth?.cliUsage?.updatedAt ?? 0)}
                        <p class="text-[11px] text-[var(--color-warning)]">Last reported usage · refresh unavailable or stale.</p>
                      {/if}
                      {#if cli.provider === 'freebuff'}
                        <FreebuffBalance account={cli.freebuffAccount} />
                      {/if}
                      {#if cli.attribution === 'unavailable' || cli.available === false}
                        <div
                          class="rounded-xl border border-[var(--color-warning)] bg-[var(--color-warning-bg)] px-3 py-2 text-[11px] text-[var(--color-text-secondary)]"
                        >
                          Usage unavailable for this account: {cli.attributionNote || 'No current usage report.'}
                        </div>
                      {:else}
                        {#if cli.usagePrecision === 'input-context-only'}
                          <div
                            class="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-1)] px-3 py-2 text-[11px] text-[var(--color-text-secondary)]"
                          >
                            {#if cli.provider === 'freebuff'}
                              Freebuff reports the input context before each model request. Its
                              current log does not expose upstream output-token usage, so these
                              token totals and API-equivalent values are input side only. These are
                              not charges or invented output estimates.
                            {:else}
                              {cli.provider} exposes input-context usage without upstream output-token
                              totals. Its OpenRouter equivalent is therefore input side only. This is
                              not an invented full inference value.
                            {/if}
                          </div>
                        {/if}
                        {#if cli.creditBalance != null}
                          <div
                            class="flex items-center justify-between rounded-xl bg-[var(--color-surface-1)] px-3 py-2 text-[11px]"
                          >
                            <span class="text-[var(--color-text-secondary)]">Codex credits</span>
                            <span class="font-mono font-semibold text-[var(--color-text-primary)]"
                              >{cli.creditBalance}</span
                            >
                          </div>
                        {/if}
                        {#if billingPane.showSubscriptionApiEquivalent && cli.apiValueMinUsd !== undefined && cli.apiValueMaxUsd !== undefined}
                          <div
                            class="w-full flex flex-wrap items-start justify-between gap-3 rounded-xl border border-[var(--color-accent)]/60 bg-[var(--color-accent)]/5 px-3 py-3 text-[11px]"
                          >
                            <span class="text-[var(--color-text-secondary)]"
                              >OpenRouter {cli.apiValueCoverage === 'full' ? 'inference' : 'input'} value
                              range · 30d</span
                            >
                            <div class="text-right">
                              <div class="font-mono font-semibold text-[var(--color-text-primary)]">
                                ${cli.apiValueMinUsd.toFixed(4)} to ${cli.apiValueMaxUsd.toFixed(4)}
                              </div>
                              {#if (cli.apiValueCoverage === 'full' ? cli.apiFreshValueUsd : cli.apiFreshInputValueUsd) !== undefined}
                                <div class="text-[11px] text-[var(--color-text-muted)]">
                                  fresh-rate value ${(
                                    cli.apiValueCoverage === 'full'
                                      ? cli.apiFreshValueUsd
                                      : cli.apiFreshInputValueUsd
                                  )?.toFixed(4) ?? ''}
                                </div>
                              {/if}
                              {#if cli.apiCacheAdjustedValueUsd !== undefined}
                                <div class="text-[11px] text-[var(--color-accent)]">
                                  observed cache reads ${cli.apiCacheAdjustedValueUsd.toFixed(4)}
                                </div>
                              {/if}
                            </div>
                          </div>
                          <div class="px-1 text-[11px] text-[var(--color-text-muted)]">
                            Estimated equivalent from OpenRouter’s current catalog, not the CLI’s actual subscription charge. This rolling 30-day comparison is independent of the daily trend selector. The range includes published cache-read,
                            fresh-input, and cache-write scenarios when available.{#if cli.cacheAccounting === 'provider-reported'}
                              The observed-cache figure applies the CLI’s reported cache-read
                              tokens.{/if}
                          </div>
                        {:else if billingPane.showSubscriptionApiEquivalent && cli.apiValueUsd !== undefined}
                          <div
                            class="w-full flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--color-accent)]/60 bg-[var(--color-accent)]/5 px-3 py-3 text-[11px]"
                          >
                            <span class="text-[var(--color-text-secondary)]"
                              >API-equivalent input value · 30d</span
                            >
                            <span class="font-mono font-semibold text-[var(--color-text-primary)]"
                              >${cli.apiValueUsd.toFixed(4)}</span
                            >
                          </div>
                        {/if}
                        {#each cli.quotas as q (q.label)}
                          {@const remainingPercent = Math.max(0, 100 - q.usedPercent)}
                          <div>
                            <div class="flex items-center justify-between text-[11px] mb-1">
                              <span class="text-[var(--color-text-secondary)] font-medium"
                                >{q.label}</span
                              >
                              <span
                                class="font-mono font-bold"
                                style="color: {q.usedPercent >= 90
                                  ? 'var(--color-error)'
                                  : q.usedPercent >= 70
                                    ? 'var(--color-warning)'
                                    : 'var(--color-text-secondary)'};"
                              >
                                {remainingPercent.toFixed(0)}% left{q.resetsAt
                                  ? ` · resets ${new Date(q.resetsAt).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}`
                                  : ''}
                              </span>
                            </div>
                            <div
                              class="h-2 w-full bg-[var(--color-surface-3)] rounded-full overflow-hidden"
                            >
                              <div
                                class="h-full rounded-full transition-all"
                                style="width: {Math.min(
                                  100,
                                  remainingPercent,
                                )}%; background: {q.usedPercent >= 90
                                  ? 'var(--color-error)'
                                  : q.usedPercent >= 70
                                    ? 'var(--color-warning)'
                                    : 'var(--color-accent)'};"
                              ></div>
                            </div>
                          </div>
                        {/each}

                        {#if cli.historyCoverage}
                          <div role="group" aria-label="Recorded token usage by period" class="min-w-0 space-y-1.5">
                            <p class="text-[11px] font-medium text-[var(--color-text-muted)]">Recorded tokens</p>
                            <div class="grid grid-cols-2 gap-2 min-w-0">
                              {#each (cli.windows ?? []).filter(w => cli.usageSource !== 'codex-app-server' || w.period !== 'hour') as w (w.period)}
                                <div class="min-w-0 rounded-lg bg-[var(--color-surface-1)] px-2.5 py-1.5">
                                  <div class="text-[11px] font-medium text-[var(--color-text-secondary)]">
                                    {cli.usageSource === 'codex-app-server' && w.period === 'day' ? 'Today (UTC)' : w.period}
                                  </div>
                                  <div class="mt-0.5 break-words text-xs font-mono font-semibold tabular-nums text-[var(--color-text-primary)]">
                                    {w.hasObservedUsage === false ? 'Unreported' : billingPane.formatTokens(w.tokensIn + w.tokensOut)}
                                  </div>
                                </div>
                              {/each}
                            </div>
                          </div>
                        {:else}<p class="text-[11px] text-[var(--color-text-muted)]">No attributable token history is available. Missing usage is not zero.</p>{/if}

                        {#if cli.historyCoverage && cli.dailyUsage?.length}
                          {@const trendKey = billingPane.subscriptionTrendKey(cli)}
                          {@const trendExpanded = billingPane.expandedSubscriptionTrends[trendKey] ?? false}
                          {@const trend = billingPane.shownUsageTrend(cli)}
                          {@const activeTrendIndex = billingPane.activeSubscriptionTrendPoints[trendKey]}
                          {@const activeTrendPoint =
                            activeTrendIndex == null ? undefined : trend[activeTrendIndex]}
                          <div
                            class="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-1)] p-3"
                          >
                            <div class="flex flex-wrap items-center justify-between gap-3 text-[11px]">
                              <span class="font-semibold text-[var(--color-text-secondary)]"
                                >Usage trend</span
                              >
                              <div class="flex flex-wrap items-center gap-1.5">
                                {#each billingPane.subscriptionRanges(cli) as range (range.value)}
                                  <button type="button" disabled={range.disabled}
                                    class="rounded-md border px-1.5 py-0.5 font-medium transition-colors disabled:opacity-40"
                                    class:border-[var(--color-accent)]={billingPane.selectedSubscriptionRange(cli) === range.value}
                                    class:border-[var(--color-border)]={billingPane.selectedSubscriptionRange(cli) !== range.value}
                                    class:text-[var(--color-accent)]={billingPane.selectedSubscriptionRange(cli) === range.value}
                                    aria-label={`${getProviderDisplayLabel(cli.provider)} usage ${range.label}`}
                                    aria-pressed={billingPane.selectedSubscriptionRange(cli) === range.value}
                                    title={range.disabled ? 'This source does not report the requested history' : ''}
                                    onclick={() => { billingPane.subscriptionTrendRanges[trendKey] = range.value; billingPane.activeSubscriptionTrendPoints[trendKey] = undefined; }}>{range.label}</button>
                                {/each}
                                <button
                                  type="button"
                                  class="ml-1 rounded-md border border-[var(--color-border)] px-1.5 py-0.5 font-medium text-[var(--color-text-secondary)] transition-colors hover:border-[var(--color-accent)] hover:text-[var(--color-accent)]"
                                  aria-expanded={trendExpanded}
                                  onclick={() =>
                                    (billingPane.expandedSubscriptionTrends[trendKey] = !trendExpanded)}
                                  >{trendExpanded ? 'Collapse' : 'Expand'}</button
                                >
                              </div>
                            </div>
                            <p class="mt-2 text-[11px] text-[var(--color-text-muted)]">
                              {cli.historyCoverage.source === 'local-records' ? 'Local recorded history · scan limited to 30 UTC days' : 'Provider-reported daily buckets'}.
                              All available means reported coverage, not lifetime. Gaps are unreported, not zero.
                            </p>
                            <!-- The range summary and hover value occupy the same fixed row.
                                 Never move the plot when pointer selection changes. -->
                            <div role="group" aria-label="Trend value" class="mt-1.5 flex h-6 min-w-0 items-center justify-between gap-2 text-[11px]">
                              <span class="min-w-0 truncate text-[var(--color-text-secondary)]">
                                {activeTrendPoint ? billingPane.formatUsageTrendDate(activeTrendPoint.date) : "Recorded range"}
                              </span>
                              <span class="shrink-0 font-mono font-semibold tabular-nums text-[var(--color-text-primary)]">
                                {activeTrendPoint
                                  ? activeTrendPoint.observed === false ? "No record" : billingPane.formatTokens(activeTrendPoint.tokens ?? 0) + " tokens"
                                  : billingPane.formatTokens(trend.reduce((sum, day) => sum + (day.observed === false ? 0 : day.tokens), 0)) + " tokens"}
                              </span>
                            </div>
                            <svg
                              class="block w-full min-w-0 {trendExpanded ? 'h-40' : 'h-24'}"
                              viewBox={trendExpanded ? '0 0 280 128' : '0 0 280 64'}
                              preserveAspectRatio="none"
                              role="img"
                              aria-label={`Daily token usage from ${billingPane.formatUsageTrendDate(trend[0]?.date)} to ${billingPane.formatUsageTrendDate(trend[trend.length - 1]?.date)}`}
                              onpointermove={(event) =>
                                billingPane.updateUsageTrendPoint(event, trendKey, trend)}
                              onpointerleave={() =>
                                (billingPane.activeSubscriptionTrendPoints[trendKey] = undefined)}
                            >
                              <line
                                x1="4"
                                y1={trendExpanded ? 124 : 60}
                                x2="276"
                                y2={trendExpanded ? 124 : 60}
                                stroke="var(--color-border)"
                                stroke-width="1" vector-effect="non-scaling-stroke"
                              />
                              {#each billingPane.usageTrendSegments(trend, trendExpanded ? 128 : 64) as segment}
                                {#if segment.includes(' ')}
                                  <polyline points={segment} fill="none" stroke="var(--color-accent)" stroke-width="2.5" vector-effect="non-scaling-stroke" stroke-linecap="round" stroke-linejoin="round" />
                                {:else}
                                  <line x1={segment.split(',')[0]} y1={segment.split(',')[1]} x2={segment.split(',')[0]} y2={segment.split(',')[1]} stroke="var(--color-accent)" stroke-width="4" stroke-linecap="round" vector-effect="non-scaling-stroke" />
                                {/if}
                              {/each}
                            </svg>
                            <div
                              class="mt-1 flex justify-between text-[11px] text-[var(--color-text-muted)]"
                            >
                              <span>{billingPane.formatUsageTrendDate(trend[0]?.date)}</span>
                              <span>{billingPane.formatUsageTrendDate(trend[trend.length - 1]?.date)}</span>
                            </div>
                          </div>
                        {/if}

                        {#if cli.byModel?.length}
                          <div class="space-y-1.5">
                            {#each cli.byModel as m (`${billingPane.subscriptionTrendKey(cli)}::${m.model}`)}
                              <UsageModelDisclosure
                                name={formatModelDisplayName(m.model, {provider: cli.provider, displayName: m.displayName})}
                                tokens={billingPane.formatTokens(m.tokensIn + m.tokensOut)}>
                                <div>{billingPane.formatTokens(m.tokensIn)} recorded input {#if cli.usagePrecision !== 'input-context-only'} · {billingPane.formatTokens(m.tokensOut)} recorded output tokens{:else} · Output unreported{/if}</div>
                                {#if billingPane.showSubscriptionApiEquivalent && (m.apiEquivalent || m.apiProvider)}
                                  <div
                                    class="mt-0.5 flex items-center gap-1 text-[11px] text-[var(--color-text-muted)]"
                                  >
                                    <span class="font-medium">API equivalent</span>
                                    <span
                                      class="font-mono text-[var(--color-accent)]/80 truncate"
                                      title={m.apiEquivalent ?? m.apiProvider ?? ''}
                                    >
                                      {m.apiProvider ? `${m.apiProvider}/` : ''}{m.apiEquivalent ??
                                        '(unmapped)'}
                                    </span>
                                    {#if m.apiEquivalent && m.apiEquivalent === m.model}
                                      <span class="text-[var(--color-text-muted)] italic"
                                        >(same)</span
                                      >
                                    {/if}
                                  </div>
                                {/if}
                                <!-- Model context is catalog metadata, not usage;
                                     it is deliberately absent from Billing. -->
                                {#if billingPane.showSubscriptionApiEquivalent &&
                                  (m.apiValueUsd !== undefined ||
                                    m.apiValueMinUsd !== undefined ||
                                    m.apiCacheAdjustedValueUsd !== undefined)}
                                  <div
                                    class="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-[var(--color-text-muted)]"
                                  >
                                    {#if billingPane.showSubscriptionApiEquivalent && m.apiValueMinUsd !== undefined && m.apiValueMaxUsd !== undefined}
                                      <span
                                        >OpenRouter {m.apiValueCoverage === 'full'
                                          ? 'inference'
                                          : 'input'}
                                        <span class="font-mono text-[var(--color-text-secondary)]"
                                          >${m.apiValueMinUsd.toFixed(4)} to ${m.apiValueMaxUsd.toFixed(
                                            4,
                                          )}</span
                                        ></span
                                      >
                                    {:else if billingPane.showSubscriptionApiEquivalent && m.apiValueUsd !== undefined}
                                      <span
                                        >API input value
                                        <span class="font-mono text-[var(--color-text-secondary)]"
                                          >${m.apiValueUsd.toFixed(4)}</span
                                        ></span
                                      >
                                    {/if}
                                    {#if billingPane.showSubscriptionApiEquivalent && m.apiCacheAdjustedValueUsd !== undefined}
                                      <span
                                        >Observed cache
                                        <span class="font-mono text-[var(--color-text-secondary)]"
                                          >${m.apiCacheAdjustedValueUsd.toFixed(4)}</span
                                        ></span
                                      >
                                    {/if}
                                  </div>
                                {/if}
                                {#if billingPane.showSubscriptionApiEquivalent && m.promptUsdPerMillion !== undefined}
                                  <div
                                    class="mt-0.5 text-[11px] text-[var(--color-text-muted)]"
                                    title={m.pricingHasThresholds
                                      ? 'OpenRouter publishes prompt size pricing thresholds. Koryphaios applies them to each recorded request.'
                                      : 'Official OpenRouter per-token pricing'}
                                  >
                                    OpenRouter $/M: fresh
                                    <span class="font-mono"
                                      >${billingPane.formatUsdRate(m.promptUsdPerMillion)}</span
                                    >{#if m.completionUsdPerMillion !== undefined}, output
                                      <span class="font-mono"
                                        >${billingPane.formatUsdRate(m.completionUsdPerMillion)}</span
                                      >{/if}{#if m.cacheReadUsdPerMillion !== undefined}, cache read
                                      <span class="font-mono"
                                        >${billingPane.formatUsdRate(m.cacheReadUsdPerMillion)}</span
                                      >{/if}{#if m.cacheWriteUsdPerMillion !== undefined}, cache
                                      write
                                      <span class="font-mono"
                                        >${billingPane.formatUsdRate(m.cacheWriteUsdPerMillion)}</span
                                      >{/if}{#if m.pricingHasThresholds}
                                      <span class="italic"> · size-tiered</span>{/if}
                                  </div>
                                {/if}
                              </UsageModelDisclosure>
                            {/each}
                          </div>
                        {/if}

                      {/if}
                    </div>
                  {/each}
                </div>
              </div>
            {:else if billingPane.billingLiveLoading && billingPane.billingCredits}
              <div
                class="flex items-center gap-2 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-2)] px-4 py-3 text-xs text-[var(--color-text-secondary)]"
                role="status"
              >
                <RefreshCw size={13} class="animate-spin text-[var(--color-accent)]" />
                Loading subscription usage…
              </div>
            {/if}

            {#if billingPane.billingCredits?.balances?.length}
              <div class="space-y-4">
                <h3 class="text-sm font-bold text-[var(--color-text-primary)] ml-1">
                  API account balances
                </h3>
                <div class="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  {#each billingPane.billingCredits.balances as bal (bal.provider)}
                    <div
                      class="billing-panel rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-2)] p-4 text-center"
                    >
                      <div
                        class="w-8 h-8 mx-auto rounded-lg bg-[var(--color-surface-3)] flex items-center justify-center p-1.5 mb-2"
                      >
                        <ProviderIcon provider={bal.provider} size={20} class="w-full h-full" />
                      </div>
                      <div
                        class="text-lg font-black font-mono"
                        style="color: {bal.availableUsd != null
                          ? 'var(--color-success)'
                          : bal.allowanceUsedPercent != null
                            ? bal.allowanceUsedPercent >= 90
                              ? 'var(--color-error)'
                              : bal.allowanceUsedPercent >= 70
                                ? 'var(--color-warning)'
                                : 'var(--color-success)'
                            : 'var(--color-text-muted)'};"
                      >
                        {bal.availableUsd != null
                          ? `${bal.availableUsd.toFixed(2)}`
                          : bal.allowanceUsedPercent != null
                            ? `${Math.max(0, Math.round(100 - bal.allowanceUsedPercent))}% left`
                            : 'Not available'}
                      </div>
                      {#if bal.availableUsd == null && bal.allowanceUsedPercent != null}
                        <div class="text-[10px] font-mono tabular-nums text-[var(--color-text-muted)]">
                          {Math.round(bal.allowanceUsedPercent)}% used
                        </div>
                      {/if}
                      <div class="text-xs font-medium text-[var(--color-text-muted)] mt-1">
                        {getProviderDisplayLabel(bal.provider)}
                      </div>
                      <div
                        class="mt-0.5 text-[10px] tabular-nums text-[var(--color-text-muted)]/80"
                        title="When this balance was last read from the provider"
                      >
                        {billingPane.formatProbeAge(bal.fetchedAt)}
                      </div>
                      {#if bal.usedUsd != null || bal.plan || bal.allowanceResetsAt || bal.detail}
                        <div class="mt-1 space-y-0.5 text-[11px] text-[var(--color-text-muted)]">
                          {#if bal.usedUsd != null}
                            <div>${bal.usedUsd.toFixed(2)} used</div>
                          {/if}
                          {#if bal.plan || bal.allowanceResetsAt}
                            <div>
                              {[
                                bal.plan ? `${bal.plan} plan` : '',
                                bal.allowanceResetsAt
                                  ? `resets ${billingPane.formatBalanceReset(bal.allowanceResetsAt)}`
                                  : '',
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </div>
                          {/if}
                          {#if bal.detail}
                            <div class="break-words leading-snug" title={bal.detail}>
                              {bal.detail}
                            </div>
                          {/if}
                        </div>
                      {/if}
                    </div>
                  {/each}
                </div>
              </div>
            {:else if billingPane.billingLiveLoading && billingPane.billingCredits}
              <div
                class="flex items-center gap-2 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-2)] px-4 py-3 text-xs text-[var(--color-text-secondary)]"
                role="status"
              >
                <RefreshCw size={13} class="animate-spin text-[var(--color-accent)]" />
                Loading provider balances…
              </div>
            {/if}

            <div class="space-y-4">
              <div class="ml-1">
                <h3 class="text-sm font-bold text-[var(--color-text-primary)]">
                  Tracked API spend by provider
                </h3>
                <p class="mt-1 text-[11px] text-[var(--color-text-muted)]">
                  Expand a provider for exact model-level tracked spend. Unknown pricing stays
                  unknown.
                </p>
              </div>
              <div class="space-y-2">
                {#if billingPane.billingCredits?.byProvider?.length}
                  {#each billingPane.billingCredits.byProvider as prov (prov.name)}
                    <div
                      class="billing-panel overflow-hidden rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-2)]"
                    >
                      <button
                        type="button"
                        class="flex w-full items-center gap-3 p-4 text-left transition-colors hover:bg-[var(--color-surface-3)]"
                        aria-expanded={billingPane.expandedBillingProviders[prov.name] ?? false}
                        onclick={() =>
                          (billingPane.expandedBillingProviders[prov.name] = !(
                            billingPane.expandedBillingProviders[prov.name] ?? false
                          ))}
                      >
                        <span
                          class="w-4 shrink-0 text-[11px] text-[var(--color-text-muted)]"
                          aria-hidden="true"
                        >
                          {billingPane.expandedBillingProviders[prov.name] ? '▼' : '▶'}
                        </span>
                        <span
                          class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--color-surface-3)] p-1.5"
                        >
                          <ProviderIcon provider={prov.name} size={20} class="h-full w-full" />
                        </span>
                        <span class="min-w-0 flex-1">
                          <span
                            class="block truncate text-xs font-semibold text-[var(--color-text-primary)]"
                            >{getProviderDisplayLabel(prov.name)}</span
                          >
                          <span class="text-[11px] font-mono text-[var(--color-text-muted)]"
                            >{billingPane.formatTokens((prov.tokensIn ?? 0) + (prov.tokensOut ?? 0))} tokens</span
                          >
                        </span>
                        <span class="text-right">
                          <span
                            class="block text-xs font-mono font-bold text-[var(--color-text-secondary)]"
                          >
                            {prov.hasKnownCost === false
                              ? '$?.??'
                              : billingPane.formatBillingUsd(prov.spendUsd ?? (prov.spendCents ?? 0) / 100)}
                          </span>
                          {#if prov.pricingIncomplete}<span
                              class="text-[11px] text-[var(--color-warning)]"
                              >pricing incomplete</span
                            >{/if}
                        </span>
                      </button>
                      {#if billingPane.expandedBillingProviders[prov.name]}
                        <div
                          class="space-y-1.5 border-t border-[var(--color-border)] bg-[var(--color-surface-1)] px-3 py-2"
                        >
                          {#each prov.models ?? [] as model (`${prov.name}::${model.model}`)}
                            <UsageModelDisclosure name={formatModelDisplayName(model.model, {provider: prov.name, displayName: model.displayName})} tokens={billingPane.formatTokens((model.tokensIn ?? 0) + (model.tokensOut ?? 0))}>
                              <div class="flex flex-wrap justify-between gap-2">
                                <span>Recorded spend</span>
                                <span class="font-mono text-[var(--color-text-primary)]">{model.hasKnownCost === false || (model.spendUsd == null && model.spendCents == null) ? 'Unpriced' : billingPane.formatBillingUsd(model.spendUsd ?? (model.spendCents ?? 0) / 100)}</span>
                              </div>
                              {#if model.pricingIncomplete}<span class="text-[var(--color-warning)]">Pricing incomplete</span>{/if}
                            </UsageModelDisclosure>
                          {/each}
                        </div>
                      {/if}
                    </div>
                  {/each}
                {:else}
                  <div
                    class="rounded-xl border border-dashed border-[var(--color-border)] px-4 py-5 text-center"
                  >
                    <p class="text-xs text-[var(--color-text-muted)]">
                      No tracked API usage recorded yet
                    </p>
                  </div>
                {/if}
              </div>
            </div>

            {#if active && open}
              <ProviderMemory
                revision={billingPane.billingCredits}
                getProviderDisplayLabel={providersStore.getProviderDisplayLabel}
              />
            {/if}

            <div
              class="billing-panel space-y-3 rounded-2xl border border-[var(--color-border)] bg-[var(--color-surface-2)] p-4"
            >
              <button
                type="button"
                class="flex w-full items-center gap-3 text-left"
                aria-expanded={billingPane.billingControlsExpanded}
                aria-controls="billing-controls-body"
                onclick={() => (billingPane.billingControlsExpanded = !billingPane.billingControlsExpanded)}
              >
                <span class="min-w-0 flex-1">
                  <span class="block text-sm font-bold text-[var(--color-text-primary)]"
                    >Billing controls</span
                  >
                  <span class="mt-1 block text-[11px] text-[var(--color-text-muted)]">
                    Choose which providers contribute to Billing totals and live balance probes.
                    {#if billingPane.billingCredits?.availableBillingProviders?.length}
                      {billingPane.billingCredits.availableBillingProviders.filter((provider: string) =>
                        billingPane.billingProviderIncluded(provider),
                      ).length} of {billingPane.billingCredits.availableBillingProviders.length} included.
                    {/if}
                  </span>
                </span>
                <span
                  class="shrink-0 text-[11px] font-semibold text-[var(--color-text-muted)]"
                  aria-hidden="true"
                >
                  {billingPane.billingControlsExpanded ? 'Hide' : 'Show'}
                </span>
                <ChevronDown
                  size={16}
                  class="shrink-0 text-[var(--color-text-muted)] transition-transform {billingPane.billingControlsExpanded
                    ? 'rotate-180'
                    : ''}"
                />
              </button>
              {#if billingPane.billingControlsExpanded}
                <div id="billing-controls-body" class="space-y-3">
                  <SettingsSwitch
                    compact
                    checked={billingPane.showSubscriptionApiEquivalent}
                    label="Show API-equivalent costs"
                    description="Show the estimated API value of subscription usage separately from recorded spend."
                    onchange={() => void billingPane.toggleSubscriptionApiEquivalent()}
                  />
                  {#if billingPane.billingCredits?.availableBillingProviders?.length}
                    <div class="relative">
                      <Search
                        size={13}
                        class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)]"
                      />
                      <label for="billing-controls-search" class="sr-only"
                        >Search billing providers</label
                      >
                      <input
                        id="billing-controls-search"
                        type="search"
                        bind:value={billingPane.billingControlsSearch}
                        placeholder="Search providers..."
                        class="h-9 w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-1)] pl-8 pr-8 text-xs text-[var(--color-text-primary)] outline-none placeholder:text-[var(--color-text-muted)] hover:border-[var(--color-border-bright)] focus-visible:border-[var(--color-accent)]"
                      />
                      {#if billingPane.billingControlsSearch}
                        <button
                          type="button"
                          aria-label="Clear billing provider search"
                          onclick={() => (billingPane.billingControlsSearch = '')}
                          class="absolute right-1.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-md text-[var(--color-text-muted)] hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]/60"
                        >
                          <X size={12} />
                        </button>
                      {/if}
                    </div>
                    {@const billingControlsQuery = billingPane.billingControlsSearch.trim().toLocaleLowerCase()}
                    {@const filteredBillingProviders = (
                      billingPane.billingCredits.availableBillingProviders as string[]
                    ).filter((provider: string) => {
                      if (!billingControlsQuery) return true;
                      return (
                        provider.toLocaleLowerCase().includes(billingControlsQuery) ||
                        getProviderDisplayLabel(provider)
                          .toLocaleLowerCase()
                          .includes(billingControlsQuery)
                      );
                    })}
                    {#if filteredBillingProviders.length}
                      <div class="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
                        {#each filteredBillingProviders as provider (provider)}
                          <SettingsSwitch
                            compact
                            checked={billingPane.billingProviderIncluded(provider)}
                            label={getProviderDisplayLabel(provider)}
                            description="Include this provider in Billing"
                            onchange={() => void billingPane.toggleBillingProvider(provider)}
                          />
                        {/each}
                      </div>
                    {:else}
                      <div
                        class="rounded-xl border border-dashed border-[var(--color-border)] px-3 py-5 text-center"
                      >
                        <p class="text-xs font-medium text-[var(--color-text-secondary)]">
                          No providers match “{billingPane.billingControlsSearch.trim()}”
                        </p>
                        <button
                          type="button"
                          class="mt-2 min-h-9 rounded-lg px-3 text-[11px] font-medium text-[var(--color-accent)] hover:bg-[var(--color-surface-2)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]/60"
                          onclick={() => (billingPane.billingControlsSearch = '')}>Clear search</button
                        >
                      </div>
                    {/if}
                  {/if}
                </div>
              {/if}
            </div>
          </div>
        </div>
