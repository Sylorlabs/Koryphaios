/**
 * Billing & usage settings pane state — the feature state that used to live in
 * `SettingsDrawer.svelte`. Module singleton so loaded credits, filter
 * preferences and expanded panels survive closing and reopening the drawer,
 * matching the previous always-mounted drawer fields.
 */

import { apiUrl } from '$lib/utils/api-url';
import { apiFetch, parseJsonResponse } from '$lib/api.svelte';
import { toastStore } from '$lib/stores/toast.svelte';
import { settingsShell } from '../settings-shell-state.svelte';
import { billingDisplay } from '$lib/stores/billing-display.svelte';
import type { BillingCreditsRaw, RawCliUsage } from '$lib/utils/usage-analytics';
type SubscriptionRange = 'today' | '7d' | '30d' | '90d' | 'all';
import { formatProbeAge as formatProbeAgeUtil } from '$lib/utils/usage-analytics';
import { visibleInterval } from '$lib/utils/visible-interval';

function createBillingPaneState() {
  let billingSummaryLoading = $state(false);
  let billingLiveLoading = $state(false);
  let billingCredits = $state<BillingCreditsRaw | null>(null);
  // Environment scope belongs to the billing dashboard, where it filters real
  // usage data. It is intentionally not a global Settings-header control.
  let settingsEnvironmentScope = $state('all');
  let billingError = $state<string | null>(null);
  let billingLiveError = $state<string | null>(null);
  let billingRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let expandedSubscriptionTrends = $state<Record<string, boolean>>({});
  let subscriptionTrendRanges = $state<Record<string, SubscriptionRange>>({});
  let selectedSubscriptionAccounts = $state<Record<string, string>>({});
  let activeSubscriptionTrendPoints = $state<Record<string, number | undefined>>({});
  let expandedBillingProviders = $state<Record<string, boolean>>({});
  let billingControlsExpanded = $state(false);
  let billingControlsSearch = $state('');

  function billingProviderIncluded(provider: string): boolean {
    return !billingDisplay.current.excludedProviders.includes(provider.toLowerCase());
  }

  // The arbitrary calendar range currently applied in the usage dashboard. It
  // is only sent to the billing summary route, which is the one that reports
  // window analytics, so preset behavior stays byte-identical when it is null.
  let billingDateRange = $state<{ startTs: number; endTs: number } | null>(null);

  function billingApiPath(path: string, forceRefresh = false): string {
    const params = new URLSearchParams();
    if (forceRefresh) params.set('refresh', '1');
    for (const provider of billingDisplay.current.excludedProviders)
      params.append('excludeProvider', provider);
    if (billingDateRange && path === '/api/billing/summary') {
      params.set('from', String(billingDateRange.startTs));
      params.set('to', String(billingDateRange.endTs));
    }
    const query = params.toString();
    return `${path}${query ? `?${query}` : ''}`;
  }

  /** Applies or clears the dashboard's custom range and refetches summary data. */
  async function setBillingDateRange(range: { startTs: number; endTs: number } | null) {
    billingDateRange = range;
    await fetchBillingSummary(false);
  }

  function toggleBillingProvider(provider: string) {
    const normalized = provider.toLowerCase();
    const current = billingDisplay.current.excludedProviders;
    const excludedProviders = billingProviderIncluded(normalized)
      ? [...current, normalized]
      : current.filter((item) => item !== normalized);
    return billingDisplay.save({ excludedProviders });
  }

  function toggleSubscriptionApiEquivalent() {
    return billingDisplay.save({
      showSubscriptionApiEquivalent: !billingDisplay.current.showSubscriptionApiEquivalent,
    });
  }

  function formatBillingUsd(value: number | null | undefined, minimumDigits = 2): string {
    if (value == null || !Number.isFinite(value)) return '$?.??';
    if (value === 0) return '$0.00';
    const digits =
      value >= 100 ? Math.max(minimumDigits, 2) : value >= 1 ? Math.max(minimumDigits, 4) : 6;
    return `$${value.toFixed(digits)}`;
  }

  function formatTokens(n: number): string {
    if (!Number.isFinite(n) || n <= 0) return '0';
    if (n >= 1e9) return (n / 1e9).toFixed(1) + 'B';
    if (n >= 1e6) return (n / 1e6).toFixed(1) + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k';
    return String(n);
  }

  function formatUsdRate(n: number): string {
    return n.toLocaleString(undefined, { maximumFractionDigits: 6 });
  }

  function subscriptionTrendKey(cli: { provider?: string; accountId?: string }) {
    return JSON.stringify([cli.provider ?? 'cli', cli.accountId ?? null]);
  }

  /** Only exact provider/account identity joins a report to a detected profile. */
  function subscriptionGroups() {
    const reports = new Map<string, RawCliUsage>();
    for (const cli of billingCredits?.cliUsage ?? []) {
      if (!billingProviderIncluded(cli.provider)) continue;
      const key = subscriptionTrendKey(cli);
      if (reports.has(key)) {
        reports.set(key, {
          provider: cli.provider,
          accountId: cli.accountId,
          accountLabel: cli.accountLabel,
          available: false,
          attribution: 'unavailable',
          attributionNote: 'Ambiguous duplicate account report',
        });
      } else reports.set(key, cli);
    }
    for (const account of billingCredits?.detectedCliAccounts ?? []) {
      if (!billingProviderIncluded(account.provider)) continue;
      const key = subscriptionTrendKey({ provider: account.provider, accountId: account.id });
      const report = reports.get(key);
      reports.set(
        key,
        report
          ? { ...report, connectionState: account.connectionState }
          : {
              provider: account.provider,
              accountId: account.id,
              accountLabel: account.label,
              accountEmail: account.email ?? undefined,
              planType: account.plan ?? undefined,
              connectionState: account.connectionState,
              available: false,
              attribution: 'unavailable',
              attributionNote: 'No account-separated usage report is available yet',
            },
      );
    }
    const groups = new Map<string, RawCliUsage[]>();
    for (const cli of reports.values())
      groups.set(cli.provider, [...(groups.get(cli.provider) ?? []), cli]);
    return [...groups].map(([provider, accounts]) => ({
      provider,
      accounts,
      selected:
        accounts.find((a) => subscriptionTrendKey(a) === selectedSubscriptionAccounts[provider]) ??
        accounts[0],
    }));
  }
  function selectSubscriptionAccount(provider: string, key: string) {
    if (
      subscriptionGroups()
        .find((g) => g.provider === provider)
        ?.accounts.some((a) => subscriptionTrendKey(a) === key)
    )
      selectedSubscriptionAccounts[provider] = key;
  }
  const DAY_MS = 86400000;
  const dayMs = (date: string) => Date.parse(date + 'T00:00:00Z');
  function subscriptionRanges(
    cli: RawCliUsage,
  ): Array<{ value: SubscriptionRange; label: string; disabled: boolean }> {
    const h = cli.historyCoverage;
    const span = h ? Math.round((dayMs(h.through) - dayMs(h.from)) / DAY_MS) + 1 : 0;
    return [
      { value: 'today', label: 'Last UTC day', disabled: span < 1 },
      { value: '7d', label: '7 days', disabled: span < 7 },
      { value: '30d', label: '30 days', disabled: span < 30 },
      { value: '90d', label: '90 days', disabled: span < 90 || h?.supports90Days !== true },
      { value: 'all', label: 'All available', disabled: span < 1 },
    ];
  }
  function selectedSubscriptionRange(cli: RawCliUsage): SubscriptionRange {
    const ranges = subscriptionRanges(cli);
    const selected = subscriptionTrendRanges[subscriptionTrendKey(cli)] ?? '30d';
    return ranges.some((r) => r.value === selected && !r.disabled) ? selected : 'all';
  }
  function shownUsageTrend(cli: RawCliUsage) {
    const h = cli.historyCoverage;
    if (!h) return [];
    const range = selectedSubscriptionRange(cli);
    const count =
      range === 'today' ? 1 : range === '7d' ? 7 : range === '30d' ? 30 : range === '90d' ? 90 : 0;
    const from = count
      ? new Date(dayMs(h.through) - (count - 1) * DAY_MS).toISOString().slice(0, 10)
      : h.from;
    const result = (cli.dailyUsage ?? [])
      .filter((d) => d.date >= from && d.date <= h.through)
      .sort((a, b) => a.date.localeCompare(b.date));
    // Missing generated days are not zero usage. Boundary sentinels preserve the actual range.
    if (!result.some((d) => d.date === from))
      result.unshift({ date: from, tokens: 0, observed: false });
    if (h.through !== from && !result.some((d) => d.date === h.through))
      result.push({ date: h.through, tokens: 0, observed: false });
    return result;
  }
  function usageTrendSegments(
    dailyUsage: Array<{ date: string; tokens: number; observed?: boolean }>,
    height = 64,
  ): string[] {
    if (!dailyUsage.length) return [];
    const max = dailyUsage.reduce((m, d) => (d.observed === false ? m : Math.max(m, d.tokens)), 1);
    const first = dayMs(dailyUsage[0].date),
      last = dayMs(dailyUsage[dailyUsage.length - 1].date);
    const result: string[] = [];
    let points: string[] = [];
    let prior = -Infinity;
    const finish = () => {
      if (points.length) result.push(points.join(' '));
      points = [];
    };
    for (const d of dailyUsage) {
      const ms = dayMs(d.date);
      if (d.observed === false || ms - prior !== DAY_MS) finish();
      if (d.observed === false) {
        prior = ms;
        continue;
      }
      const x = first === last ? 140 : 4 + ((ms - first) / (last - first)) * 272;
      const y = height - 4 - (Math.max(0, d.tokens) / max) * (height - 8);
      points.push(`${x.toFixed(1)},${y.toFixed(1)}`);
      prior = ms;
    }
    finish();
    return result;
  }
  function formatBalanceReset(ms: number | undefined): string {
    if (ms == null || !Number.isFinite(ms)) return '';
    return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(
      new Date(ms),
    );
  }

  function formatUsageTrendDate(date: string | undefined): string {
    if (!date) return '';
    return new Intl.DateTimeFormat(undefined, {
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(new Date(`${date}T00:00:00Z`));
  }

  function updateUsageTrendPoint(
    event: PointerEvent,
    key: string,
    dailyUsage: Array<{ date?: string; tokens?: number }>,
  ) {
    const bounds = (event.currentTarget as SVGSVGElement).getBoundingClientRect();
    if (!bounds.width || !dailyUsage.length) return;
    const ratio = Math.max(0, Math.min(1, (((event.clientX - bounds.left) / bounds.width) * 280 - 4) / 272));
    const first = dayMs(dailyUsage[0].date ?? ''),
      last = dayMs(dailyUsage[dailyUsage.length - 1].date ?? '');
    const desired = first + Math.round((ratio * (last - first)) / DAY_MS) * DAY_MS;
    const nextIndex = dailyUsage.findIndex((d) => dayMs(d.date ?? '') === desired);
    // Pointer events arrive far more often than the selected day can change.
    // Avoid invalidating the whole settings drawer for identical points.
    if (activeSubscriptionTrendPoints[key] === nextIndex) return;
    activeSubscriptionTrendPoints[key] = nextIndex < 0 ? undefined : nextIndex;
  }

  // The billing panel reads two endpoints: /summary carries the local ledger
  // data (spend, analytics, accounts) and /live the slower CLI/balance probes.
  // Each merges into billingCredits as it arrives so the fast part is never
  // held back by the slow one.
  function mergeBillingPayload(data: BillingCreditsRaw | null | undefined) {
    const providers = new Set<string>([
      ...(billingCredits?.availableBillingProviders ?? []),
      ...(data?.availableBillingProviders ?? []),
    ]);
    billingCredits = {
      ...(billingCredits ?? {}),
      ...data,
      availableBillingProviders: [...providers].sort((a, b) => a.localeCompare(b)),
    };
  }

  let summaryRevision = 0;
  async function fetchBillingSummary(forceRefresh: boolean) {
    const revision = ++summaryRevision;
    billingSummaryLoading = true;
    try {
      const res = await apiFetch(
        apiUrl(billingApiPath('/api/billing/summary', forceRefresh)),
        {},
        15_000,
      );
      if (revision !== summaryRevision) return;
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        billingError =
          text && text.trim()
            ? `Billing API not available (${res.status})`
            : 'Billing API not available';
        return;
      }
      const data = await parseJsonResponse(res);
      if (revision !== summaryRevision) return;
      if (data?.ok === false) {
        billingError = data.error || 'Billing API returned an error';
        return;
      }
      mergeBillingPayload(data);
    } catch (e: unknown) {
      if (revision !== summaryRevision) return;
      billingError = e instanceof Error ? e.message : String(e);
    } finally {
      if (revision === summaryRevision) billingSummaryLoading = false;
    }
  }

  let liveRevision = 0;
  async function fetchBillingLive(forceRefresh: boolean) {
    const revision = ++liveRevision;
    billingLiveLoading = true;
    try {
      let res = await apiFetch(
        apiUrl(billingApiPath('/api/billing/live', forceRefresh)),
        {},
        15_000,
      );
      if (!res.ok && (res.status === 500 || res.status === 408) && forceRefresh) {
        // Some environments stall during refresh work (provider APIs, heavy log
        // scans); drop to cached mode and keep the UI usable.
        res = await apiFetch(apiUrl(billingApiPath('/api/billing/live')), {}, 15_000);
      }
      if (revision !== liveRevision) return;
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        billingLiveError =
          text && text.trim()
            ? `Billing live data not available (${res.status})`
            : 'Billing live data not available';
        return;
      }
      const data = await parseJsonResponse(res);
      if (revision !== liveRevision) return;
      if (data?.ok === false) {
        billingLiveError = data.error || 'Billing API returned an error';
        return;
      }
      mergeBillingPayload(data);
      if (!data?.refreshing) {
        lastLiveLoadedAt = Date.now();
      }
      // Slow CLI scans and provider balances complete in the background. Keep
      // the drawer interactive, then refresh just the live part once.
      if (data?.refreshing) {
        billingRefreshTimer = setTimeout(() => {
          billingRefreshTimer = null;
          if (isBillingPaneActive()) void fetchBillingLive(false);
        }, 1_500);
      }
    } catch (e: unknown) {
      if (revision !== liveRevision) return;
      billingLiveError = e instanceof Error ? e.message : String(e);
    } finally {
      if (revision === liveRevision) billingLiveLoading = false;
    }
  }

  async function loadBillingCredits(forceRefresh = false) {
    if (billingRefreshTimer) {
      clearTimeout(billingRefreshTimer);
      billingRefreshTimer = null;
    }
    billingError = null;
    billingLiveError = null;
    await Promise.allSettled([fetchBillingSummary(forceRefresh), fetchBillingLive(forceRefresh)]);
  }

  /**
   * How long the panel's figures may sit before they are re-read. The spend
   * ledger changes on every turn, so an open panel re-reads it every 30s and
   * picks up fresh provider quota/balance probes every 60s via backend TTLs.
   */
  const BILLING_AUTO_REFRESH_MS = 30_000;
  /** Re-visiting the Billing pane after more than 60s forces a live probe so
   *  quotas and balances are never stuck on a previous session's numbers. */
  const BILLING_VISIT_FORCE_REFRESH_MS = 60_000;
  let lastLiveLoadedAt = $state<number | null>(null);
  let billingAutoRefreshStop: (() => void) | null = null;

  /** Called every time the user opens or switches to the Billing pane. */
  function onBillingPaneVisit(): void {
    if (billingSummaryLoading || billingLiveLoading) return;
    const stale =
      !billingCredits ||
      lastLiveLoadedAt === null ||
      Date.now() - lastLiveLoadedAt >= BILLING_VISIT_FORCE_REFRESH_MS;
    void loadBillingCredits(stale);
  }

  /** Starts the open-panel refresh loop; returns the function that stops it. */
  function startBillingAutoRefresh(): () => void {
    stopBillingAutoRefresh();
    billingAutoRefreshStop = visibleInterval(() => {
      if (!isBillingPaneActive()) return;
      // Non-forced on the timer: local ledger updates every tick, while
      // backend 60s TTLs refresh provider quotas and balances once per minute.
      if (billingSummaryLoading || billingLiveLoading) return;
      void loadBillingCredits(false);
    }, BILLING_AUTO_REFRESH_MS);
    return stopBillingAutoRefresh;
  }

  function stopBillingAutoRefresh() {
    billingAutoRefreshStop?.();
    billingAutoRefreshStop = null;
  }

  let apiUsage = $state<{
    entries: Array<{
      id: string;
      ts: number;
      kind: string;
      provider: string;
      model: string;
      estimatedCostUsd?: number;
      detail?: string;
    }>;
    totals: {
      totalCount: number;
      byKind: Record<string, number>;
      estimatedCostUsd?: number;
    };
  } | null>(null);
  let apiUsageLoading = $state(false);
  let apiUsageError = $state<string | null>(null);

  async function loadApiUsage() {
    apiUsageLoading = true;
    apiUsageError = null;
    try {
      const res = await apiFetch(apiUrl('/api/usage?limit=25'));
      const data = await parseJsonResponse(res);
      if (!res.ok || !data?.ok) throw new Error(data?.error || `Usage API returned ${res.status}`);
      apiUsage = data.data;
    } catch (e: unknown) {
      apiUsageError = e instanceof Error ? e.message : String(e);
    } finally {
      apiUsageLoading = false;
    }
  }

  async function exportUsageCsv() {
    try {
      const res = await apiFetch(apiUrl('/api/usage/export'));
      if (!res.ok) throw new Error(`Export failed (${res.status})`);
      const blob = await res.blob();
      const anchor = document.createElement('a');
      anchor.href = URL.createObjectURL(blob);
      anchor.download = `koryphaios-api-usage-${new Date().toISOString().slice(0, 10)}.csv`;
      anchor.click();
      // Defer revocation: older WKWebView builds cancel in-flight downloads
      // when the URL is revoked synchronously.
      setTimeout(() => URL.revokeObjectURL(anchor.href), 0);
    } catch (e: unknown) {
      toastStore.error(e instanceof Error ? e.message : 'Could not export usage');
    }
  }

  function formatApiUsageKind(kind: string): string {
    if (kind === 'image') return 'Image';
    if (kind === 'tts') return 'Speech';
    if (kind === 'stt') return 'Transcribe';
    return kind;
  }

  // The live-refresh timer inside fetchBillingLive used to re-check the
  // drawer's open/active state before refetching; the pane component is the
  // only mounted observer of that, so the check reads the shell singleton.
  function isBillingPaneActive(): boolean {
    return settingsShell.drawerOpen && settingsShell.activeTab === 'billing';
  }

  return {
    get billingSummaryLoading() {
      return billingSummaryLoading;
    },
    set billingSummaryLoading(value) {
      billingSummaryLoading = value;
    },
    get billingLiveLoading() {
      return billingLiveLoading;
    },
    set billingLiveLoading(value) {
      billingLiveLoading = value;
    },
    get billingCredits() {
      return billingCredits;
    },
    set billingCredits(value) {
      billingCredits = value;
    },
    get settingsEnvironmentScope() {
      return settingsEnvironmentScope;
    },
    set settingsEnvironmentScope(value) {
      settingsEnvironmentScope = value;
    },
    get billingViewMode() {
      return billingDisplay.current.viewMode;
    },
    set billingViewMode(value) {
      if (value !== billingDisplay.current.viewMode) void billingDisplay.save({ viewMode: value });
    },
    get billingError() {
      return billingError;
    },
    set billingError(value) {
      billingError = value;
    },
    get billingLiveError() {
      return billingLiveError;
    },
    set billingLiveError(value) {
      billingLiveError = value;
    },
    get billingRefreshTimer() {
      return billingRefreshTimer;
    },
    set billingRefreshTimer(value) {
      billingRefreshTimer = value;
    },
    get expandedSubscriptionTrends() {
      return expandedSubscriptionTrends;
    },
    set expandedSubscriptionTrends(value) {
      expandedSubscriptionTrends = value;
    },
    get subscriptionTrendRanges() {
      return subscriptionTrendRanges;
    },
    set subscriptionTrendRanges(value) {
      subscriptionTrendRanges = value;
    },
    get activeSubscriptionTrendPoints() {
      return activeSubscriptionTrendPoints;
    },
    set activeSubscriptionTrendPoints(value) {
      activeSubscriptionTrendPoints = value;
    },
    get billingExcludedProviders() {
      return billingDisplay.current.excludedProviders;
    },
    get showSubscriptionApiEquivalent() {
      return billingDisplay.current.showSubscriptionApiEquivalent;
    },
    get expandedBillingProviders() {
      return expandedBillingProviders;
    },
    set expandedBillingProviders(value) {
      expandedBillingProviders = value;
    },
    get billingControlsExpanded() {
      return billingControlsExpanded;
    },
    set billingControlsExpanded(value) {
      billingControlsExpanded = value;
    },
    get billingControlsSearch() {
      return billingControlsSearch;
    },
    set billingControlsSearch(value) {
      billingControlsSearch = value;
    },
    get apiUsage() {
      return apiUsage;
    },
    set apiUsage(value) {
      apiUsage = value;
    },
    get apiUsageLoading() {
      return apiUsageLoading;
    },
    set apiUsageLoading(value) {
      apiUsageLoading = value;
    },
    get apiUsageError() {
      return apiUsageError;
    },
    set apiUsageError(value) {
      apiUsageError = value;
    },
    billingProviderIncluded,
    billingApiPath,
    toggleBillingProvider,
    setBillingDateRange,
    toggleSubscriptionApiEquivalent,
    formatBillingUsd,
    formatTokens,
    formatUsdRate,
    subscriptionTrendKey,
    subscriptionGroups,
    selectSubscriptionAccount,
    subscriptionRanges,
    selectedSubscriptionRange,
    shownUsageTrend,
    usageTrendSegments,
    formatBalanceReset,
    formatProbeAge: formatProbeAgeUtil,
    formatUsageTrendDate,
    updateUsageTrendPoint,
    mergeBillingPayload,
    fetchBillingSummary,
    fetchBillingLive,
    loadBillingCredits,
    onBillingPaneVisit,
    startBillingAutoRefresh,
    stopBillingAutoRefresh,
    loadApiUsage,
    exportUsageCsv,
    formatApiUsageKind,
  };
}

export const billingPane = createBillingPaneState();
