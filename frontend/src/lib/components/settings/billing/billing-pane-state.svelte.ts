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
import type { BillingCreditsRaw, UsageViewMode } from '$lib/utils/usage-analytics';
import { formatProbeAge as formatProbeAgeUtil } from '$lib/utils/usage-analytics';
import { visibleInterval } from '$lib/utils/visible-interval';

function createBillingPaneState() {
  let billingSummaryLoading = $state(false);
  let billingLiveLoading = $state(false);
  let billingCredits = $state<BillingCreditsRaw | null>(null);
  // Environment scope belongs to the billing dashboard, where it filters real
  // usage data. It is intentionally not a global Settings-header control.
  let settingsEnvironmentScope = $state('all');
  let billingViewMode = $state<UsageViewMode>('cost');
  let billingError = $state<string | null>(null);
  let billingLiveError = $state<string | null>(null);
  let billingRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  let expandedSubscriptionTrends = $state<Record<string, boolean>>({});
  let subscriptionTrendRanges = $state<Record<string, number>>({});
  let activeSubscriptionTrendPoints = $state<Record<string, number | undefined>>({});
  const BILLING_PREFERENCES_STORAGE_KEY = 'koryphaios-billing-preferences-v1';
  let billingExcludedProviders = $state<string[]>([]);
  let showSubscriptionApiEquivalent = $state(true);
  let expandedBillingProviders = $state<Record<string, boolean>>({});
  let billingControlsExpanded = $state(false);
  let billingControlsSearch = $state('');

  function loadBillingPreferences() {
    if (typeof localStorage === 'undefined') return;
    try {
      const parsed = JSON.parse(localStorage.getItem(BILLING_PREFERENCES_STORAGE_KEY) ?? '{}') as {
        excludedProviders?: string[];
        showSubscriptionApiEquivalent?: boolean;
      };
      billingExcludedProviders = Array.isArray(parsed.excludedProviders)
        ? parsed.excludedProviders.filter((provider) => typeof provider === 'string')
        : [];
      showSubscriptionApiEquivalent = true;
    } catch {
      billingExcludedProviders = [];
      showSubscriptionApiEquivalent = true;
    }
  }

  function saveBillingPreferences() {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(
        BILLING_PREFERENCES_STORAGE_KEY,
        JSON.stringify({
          excludedProviders: billingExcludedProviders,
          showSubscriptionApiEquivalent,
        }),
      );
    }
    window.dispatchEvent(new CustomEvent('kory:billing-preferences-changed'));
  }

  function billingProviderIncluded(provider: string): boolean {
    return !billingExcludedProviders.includes(provider.toLowerCase());
  }

  // The arbitrary calendar range currently applied in the usage dashboard. It
  // is only sent to the billing summary route, which is the one that reports
  // window analytics, so preset behavior stays byte-identical when it is null.
  let billingDateRange = $state<{ startTs: number; endTs: number } | null>(null);

  function billingApiPath(path: string, forceRefresh = false): string {
    const params = new URLSearchParams();
    if (forceRefresh) params.set('refresh', '1');
    for (const provider of billingExcludedProviders) params.append('excludeProvider', provider);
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

  async function toggleBillingProvider(provider: string) {
    const normalized = provider.toLowerCase();
    billingExcludedProviders = billingProviderIncluded(normalized)
      ? [...billingExcludedProviders, normalized]
      : billingExcludedProviders.filter((item) => item !== normalized);
    saveBillingPreferences();
    await loadBillingCredits();
  }

  function toggleSubscriptionApiEquivalent() {
    showSubscriptionApiEquivalent = !showSubscriptionApiEquivalent;
    saveBillingPreferences();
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
    return `${cli.provider ?? 'cli'}:${cli.accountId ?? 'aggregate'}`;
  }

  function shownUsageTrend(cli: {
    provider?: string;
    accountId?: string;
    dailyUsage?: Array<{ date?: string; tokens?: number }>;
  }) {
    const key = subscriptionTrendKey(cli);
    return (cli.dailyUsage ?? []).slice(-(subscriptionTrendRanges[key] ?? 14));
  }

  function usageTrendPoints(
    dailyUsage: Array<{ date?: string; tokens?: number }> | undefined,
    height = 64,
  ): string {
    const values = dailyUsage?.map((entry) => Math.max(0, entry.tokens ?? 0)) ?? [];
    if (!values.length) return '';
    const max = Math.max(...values, 1);
    const width = 280;
    return values
      .map((value, index) => {
        const x = values.length === 1 ? width / 2 : (index / (values.length - 1)) * width;
        const y = height - (value / max) * (height - 4) - 2;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');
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
    const ratio = Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width));
    const nextIndex = Math.min(dailyUsage.length - 1, Math.round(ratio * (dailyUsage.length - 1)));
    // Pointer events arrive far more often than the selected day can change.
    // Avoid invalidating the whole settings drawer for identical points.
    if (activeSubscriptionTrendPoints[key] === nextIndex) return;
    activeSubscriptionTrendPoints[key] = nextIndex;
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

  async function fetchBillingSummary(forceRefresh: boolean) {
    billingSummaryLoading = true;
    try {
      const res = await apiFetch(
        apiUrl(billingApiPath('/api/billing/summary', forceRefresh)),
        {},
        15_000,
      );
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        billingError =
          text && text.trim()
            ? `Billing API not available (${res.status})`
            : 'Billing API not available';
        return;
      }
      const data = await parseJsonResponse(res);
      if (data?.ok === false) {
        billingError = data.error || 'Billing API returned an error';
        return;
      }
      mergeBillingPayload(data);
    } catch (e: unknown) {
      billingError = e instanceof Error ? e.message : String(e);
    } finally {
      billingSummaryLoading = false;
    }
  }

  async function fetchBillingLive(forceRefresh: boolean) {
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
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        billingLiveError =
          text && text.trim()
            ? `Billing live data not available (${res.status})`
            : 'Billing live data not available';
        return;
      }
      const data = await parseJsonResponse(res);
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
      billingLiveError = e instanceof Error ? e.message : String(e);
    } finally {
      billingLiveLoading = false;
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

  // Was `onMount` in the drawer: preferences are loaded from localStorage once
  // per app lifetime, which is exactly what module init gives us.
  loadBillingPreferences();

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
      return billingViewMode;
    },
    set billingViewMode(value) {
      billingViewMode = value;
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
      return billingExcludedProviders;
    },
    set billingExcludedProviders(value) {
      billingExcludedProviders = value;
    },
    get showSubscriptionApiEquivalent() {
      return showSubscriptionApiEquivalent;
    },
    set showSubscriptionApiEquivalent(value) {
      showSubscriptionApiEquivalent = value;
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
    loadBillingPreferences,
    saveBillingPreferences,
    billingProviderIncluded,
    billingApiPath,
    toggleBillingProvider,
    setBillingDateRange,
    toggleSubscriptionApiEquivalent,
    formatBillingUsd,
    formatTokens,
    formatUsdRate,
    subscriptionTrendKey,
    shownUsageTrend,
    usageTrendPoints,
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
