import { Elysia } from 'elysia';
import {
  isConnectedBillingProvider,
  type BillingProviderStatusLike,
} from '../../billing/connected-provider';
export {
  isConnectedBillingProvider,
  type BillingProviderStatusLike,
} from '../../billing/connected-provider';
import {
  changeProviderMemory,
  providerMemoryAccounts,
  rememberBillingReports,
} from '../../billing/provider-memory';
import {
  getReconciliation,
  getSubscriptionStatuses,
  getKoryAccountUsage,
  getUsageCostBreakdown,
  getUsageEventsSince,
  repriceUnknownUsage,
} from '../../credit-accountant';
import {
  summarizeBillingSpend,
  summarizeSessionCosts,
  summarizeUsageAnalytics,
} from '../../billing/cost-summary';
import type { SessionCostSummary, UsageDateRange } from '../../billing/cost-summary';
import type { UsageCostBreakdownRow } from '../../credit-accountant/db';
import { filterCliUsageReports, getCliUsageReports } from '../../billing/cli-usage';
import type { CliUsageReport } from '../../billing/cli-usage';
import { getProviderBalances } from '../../billing/provider-balances';
import type { ProviderBalance } from '../../billing/provider-balances';
import { getContext } from '../../context';
import { SUBSCRIPTION_PROVIDERS } from '../../pricing';
import { refreshModelsDevCache } from '../../providers/models-dev';
import { getOpenRouterPricingCatalog } from '../../providers/openrouter-pricing';
import { discoverCliAccounts, listAllCliAccounts } from '../../providers/cli-accounts';
import { requireLocalRouteAuth } from '../../auth/local-route-auth';
import { createUserCredentialsService, type UserCredential } from '../../services';
import { serverLog } from '../../logger';
import { AuthenticationError } from '../../errors/types';

const LOCAL_USER_ID = 'local-user';
const credentialsService = createUserCredentialsService();
const LIVE_BILLING_BUDGET_MS = 2_400;
const LIVE_SOURCE_FRESH_MS = 15_000;
const LIVE_SOURCE_FAILURE_BACKOFF_MS = 10_000;
const LIVE_SOURCE_ATTEMPTS = 2;

interface LiveSourceState<T> {
  value: T;
  updatedAt?: number;
  lastAttemptAt?: number;
  lastFailureAt?: number;
  inFlight?: Promise<T>;
}

const cliUsageState: LiveSourceState<CliUsageReport[]> = { value: [] };
const balanceState: LiveSourceState<ProviderBalance[]> = { value: [] };

function withinBillingBudget<T>(
  work: Promise<T>,
  fallback: T,
): Promise<{ value: T; refreshing: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<{ value: T; refreshing: boolean }>((resolve) => {
    timer = setTimeout(
      () => resolve({ value: fallback, refreshing: true }),
      LIVE_BILLING_BUDGET_MS,
    );
    timer.unref?.();
  });
  return Promise.race([work.then((value) => ({ value, refreshing: false })), budget]).finally(
    () => {
      if (timer) clearTimeout(timer);
    },
  );
}

async function retryLiveSource<T>(name: string, loader: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= LIVE_SOURCE_ATTEMPTS; attempt += 1) {
    try {
      return await loader();
    } catch (err: unknown) {
      lastError = err;
      serverLog.warn(
        { err, source: name, attempt },
        `Billing live source attempt ${attempt} failed`,
      );
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`${name} refresh failed`);
}

function beginLiveRefresh<T>(
  name: string,
  state: LiveSourceState<T>,
  loader: () => Promise<T>,
  forceRefresh: boolean,
): Promise<T> | null {
  if (state.inFlight) return state.inFlight;
  const now = Date.now();
  if (!forceRefresh && state.updatedAt && now - state.updatedAt < LIVE_SOURCE_FRESH_MS) return null;
  if (
    !forceRefresh &&
    state.lastFailureAt &&
    now - state.lastFailureAt < LIVE_SOURCE_FAILURE_BACKOFF_MS
  ) {
    return null;
  }

  state.lastAttemptAt = now;
  const work = retryLiveSource(name, loader)
    .then((value) => {
      state.value = value;
      state.updatedAt = Date.now();
      state.lastFailureAt = undefined;
      return value;
    })
    .catch((err: unknown) => {
      state.lastFailureAt = Date.now();
      serverLog.error({ err, source: name }, 'Billing live source refresh exhausted retries');
      return state.value;
    })
    .finally(() => {
      state.inFlight = undefined;
    });
  state.inFlight = work;
  return work;
}

function liveSourceHealth<T>(state: LiveSourceState<T>, refreshing: boolean) {
  const now = Date.now();
  const status = refreshing
    ? 'refreshing'
    : state.updatedAt && now - state.updatedAt < LIVE_SOURCE_FRESH_MS
      ? 'fresh'
      : state.updatedAt
        ? 'stale'
        : state.lastFailureAt
          ? 'error'
          : 'idle';
  return {
    status,
    updatedAt: state.updatedAt ?? null,
    lastAttemptAt: state.lastAttemptAt ?? null,
    lastFailureAt: state.lastFailureAt ?? null,
  };
}

async function readLiveSource<T>(
  name: string,
  state: LiveSourceState<T>,
  loader: () => Promise<T>,
  forceRefresh: boolean,
) {
  const work = beginLiveRefresh(name, state, loader, forceRefresh);
  if (!work) {
    return { value: state.value, refreshing: false, health: liveSourceHealth(state, false) };
  }
  const result = await withinBillingBudget(work, state.value);
  return { ...result, health: liveSourceHealth(state, result.refreshing) };
}

async function safeBillingResult<T>(
  name: string,
  work: () => Promise<T> | T,
  fallback: T,
): Promise<T> {
  try {
    return await work();
  } catch (err: unknown) {
    serverLog.error({ err }, `Billing route failed while collecting ${name}`);
    return fallback;
  }
}

function excludedProviders(request: Request): Set<string> {
  return new Set(
    new URL(request.url).searchParams
      .getAll('excludeProvider')
      .map((provider) => provider.trim().toLowerCase())
      .filter(Boolean),
  );
}

function providerAllowed(provider: string, excluded: Set<string>): boolean {
  return !excluded.has(provider.trim().toLowerCase());
}

/**
 * Reads an arbitrary calendar range from `from`/`to` (epoch ms or an ISO
 * date). Returns null when either bound is missing or unusable, so the
 * endpoint falls back to the preset windows rather than guessing a range.
 */
function parseUsageDateRange(request: Request): UsageDateRange | null {
  const params = new URL(request.url).searchParams;
  const startTs = parseRangeBound(params.get('from'), 'start');
  const endTs = parseRangeBound(params.get('to'), 'end');
  if (startTs == null || endTs == null || endTs <= startTs) return null;
  return { startTs, endTs };
}

function parseRangeBound(raw: string | null, edge: 'start' | 'end'): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Numeric input is epoch milliseconds.
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric) && numeric > 0) return Math.floor(numeric);
  // `YYYY-MM-DD` is a calendar day: the start is its local midnight, the end
  // is the midnight after it so a single-day range still covers that day.
  const dayMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dayMatch) {
    const date = new Date(Number(dayMatch[1]), Number(dayMatch[2]) - 1, Number(dayMatch[3]));
    if (Number.isNaN(date.getTime())) return null;
    return edge === 'start' ? date.getTime() : date.getTime() + 24 * 60 * 60 * 1_000;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * The dashboard headline is deliberately derived from the same live provider
 * probes shown below it. A failed refresh keeps the last known good values.
 *
 * Only the balances providers actually reported are summed, and the result says
 * how complete that sum is: a provider that exposes no balance endpoint (or
 * failed to answer) is listed in `unknownProviders`. The total is a KNOWN
 * balance, never a claim about the whole account, so the UI cannot present a
 * partial sum as real.
 */
export function summarizeProviderBalances(balances: ProviderBalance[], candidates: string[] = []) {
  const reported = balances.filter((balance) => balance.availableUsd != null);
  const reportedNames = new Set(reported.map((balance) => balance.provider));
  const allNames = new Set([...candidates, ...reportedNames]);
  return {
    availableCents: reported.length
      ? Math.max(
          0,
          Math.round(reported.reduce((sum, balance) => sum + balance.availableUsd!, 0) * 100),
        )
      : null,
    providers: reported.map((balance) => balance.provider),
    unknownProviders: [...allNames].filter((name) => !reportedNames.has(name)).sort(),
    reportedCount: reported.length,
    candidateCount: allNames.size,
    // The oldest probe in the sum: the whole figure is no fresher than this.
    oldestFetchedAt: reported.length
      ? Math.min(...reported.map((balance) => balance.fetchedAt))
      : null,
  };
}

/**
 * Names of the providers billing surfaces may present: connected ones
 * only. The registry config map holds a stub entry for every catalog
 * provider, so listing its keys would present hundreds of providers the
 * user never connected.
 */
export function connectedBillingProviders(statuses: Iterable<BillingProviderStatusLike>): string[] {
  const names = new Set<string>();
  for (const status of statuses) {
    if (status?.name && status.name !== 'gemini' && isConnectedBillingProvider(status)) {
      names.add(status.name);
    }
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

function credentialMetadata(credential: UserCredential): { accountId?: string; label?: string } {
  if (credential.metadata && typeof credential.metadata === 'object') {
    return credential.metadata as { accountId?: string; label?: string };
  }
  if (typeof credential.metadata === 'string') {
    try {
      return JSON.parse(credential.metadata) as { accountId?: string; label?: string };
    } catch (err: unknown) {
      serverLog.debug({ err }, 'Credential metadata is not valid JSON, returning empty');
      return {};
    }
  }
  return {};
}

export function configuredAccounts(credentials: UserCredential[]) {
  const accounts = new Map<
    string,
    {
      id: string;
      provider: string;
      label: string;
      credentialTypes: Set<string>;
      createdAt: number;
      lastUsedAt?: number;
    }
  >();
  for (const credential of credentials.filter((entry) => entry.isActive)) {
    const metadata = credentialMetadata(credential);
    const id = metadata.accountId ?? credential.id;
    const key = `${credential.provider}:${id}`;
    const existing = accounts.get(key) ?? {
      id,
      provider: credential.provider,
      label: metadata.label?.trim() || `${credential.provider} account`,
      credentialTypes: new Set<string>(),
      createdAt: credential.createdAt,
    };
    existing.credentialTypes.add(credential.type);
    existing.createdAt = Math.min(existing.createdAt, credential.createdAt);
    if (credential.lastUsedAt != null) {
      existing.lastUsedAt = Math.max(existing.lastUsedAt ?? 0, credential.lastUsedAt);
    }
    accounts.set(key, existing);
  }
  return [...accounts.values()]
    .map((account) => ({
      ...account,
      credentialTypes: [...account.credentialTypes].sort(),
      subscription: SUBSCRIPTION_PROVIDERS.has(account.provider),
      usageAttribution: 'provider' as const,
    }))
    .sort((a, b) => b.createdAt - a.createdAt);
}

export function withDetectedCliAccounts(
  accounts: ReturnType<typeof configuredAccounts>,
  detected = discoverCliAccounts(),
) {
  const counts = new Map<string, number>();
  for (const account of detected)
    counts.set(account.provider, (counts.get(account.provider) ?? 0) + 1);
  const existing = new Set(accounts.map((account) => `${account.provider}:${account.id}`));
  const cliAccounts = detected
    .filter((account) => (counts.get(account.provider) ?? 0) > 1)
    .filter((account) => !existing.has(`${account.provider}:${account.id}`))
    .map((account) => ({
      id: account.id,
      provider: account.provider,
      label: account.label,
      credentialTypes: ['cliProfile'],
      createdAt: 0,
      lastUsedAt: undefined,
      subscription: SUBSCRIPTION_PROVIDERS.has(account.provider),
      usageAttribution: 'provider' as const,
      source: account.source,
      email: account.email,
      plan: account.plan,
      health: account.health,
      profileDir: account.profileDir,
    }));
  return [...accounts, ...cliAccounts];
}

function refreshPricingCatalogInBackground(): void {
  try {
    void Promise.resolve(refreshModelsDevCache())
      .then(() => {
        repriceUnknownUsage(1_000);
      })
      .catch((err: unknown) => {
        serverLog.debug({ err }, 'Could not refresh models.dev pricing');
      });
    void getOpenRouterPricingCatalog().catch((err: unknown) => {
      serverLog.debug({ err }, 'Could not warm OpenRouter pricing catalog');
    });
  } catch (err: unknown) {
    serverLog.debug({ err }, 'Could not schedule models.dev pricing refresh');
  }
}

/**
 * Builds the `sessions` map of `/session-costs`.
 *
 * Exported so a test can prove this payload is the complete, single source of
 * a session price: it must carry the provider breakdown, otherwise the sidebar
 * card has to fetch its own snapshot from another endpoint and can contradict
 * the row it belongs to.
 */
export function sessionCostsPayload(
  rows: UsageCostBreakdownRow[],
): Record<string, SessionCostSummary> {
  return summarizeSessionCosts(rows);
}

/**
 * Local ledger reads for the billing panel: spend summaries, usage analytics,
 * subscriptions, detected/configured accounts, and reconciliation. No live
 * provider probes, so this stays fast even when a CLI scan or balance check
 * is slow.
 */
async function buildBillingSummary(request: Request) {
  const excluded = excludedProviders(request);

  // Use the last known catalog synchronously, then refresh it for a later
  // pass. Unknown historical rows are retried in bounded local batches.
  const repricing = await safeBillingResult('repricing', () => repriceUnknownUsage(1_000), {
    scanned: 0,
    repriced: 0,
  });
  refreshPricingCatalogInBackground();

  const reconciliation = await safeBillingResult('reconciliation', () => getReconciliation(), {
    localEstimate: { totalCostUsd: 0, tokensIn: 0, tokensOut: 0, byModel: [] },
    cloudReality: [],
    driftPercent: null,
    highlightDrift: false,
  });
  const allUsageRows = await safeBillingResult(
    'usage-cost-breakdown',
    () => getUsageCostBreakdown(),
    [],
  );
  const visibleUsageRows = allUsageRows.filter((row) => providerAllowed(row.provider, excluded));
  const spend = summarizeBillingSpend(visibleUsageRows);

  const now = Date.now();
  // An arbitrary calendar range may start long before the default 91-day
  // analytics horizon, so the event fetch widens to cover the requested range.
  const requestedRange = parseUsageDateRange(request);
  const eventHorizonStart = requestedRange
    ? Math.min(now - 91 * 24 * 60 * 60 * 1_000, requestedRange.startTs)
    : now - 91 * 24 * 60 * 60 * 1_000;
  const rawUsageEvents = await safeBillingResult(
    'usage-events-since',
    () => getUsageEventsSince(eventHorizonStart),
    [],
  );
  const visibleUsageEvents = rawUsageEvents.filter((row) =>
    providerAllowed(row.provider, excluded),
  );
  const analytics = summarizeUsageAnalytics(
    visibleUsageEvents,
    now,
    undefined,
    requestedRange ?? undefined,
  );

  const providerStates = new Map(
    getContext()
      .providers.getStatus()
      .map((provider) => [provider.name, provider] as const),
  );
  const detectedCliAccounts = discoverCliAccounts().map((account) => {
    const providerState = providerStates.get(account.provider);
    return {
      ...account,
      connectionState:
        providerState?.connectionState === 'verified'
          ? ('connected' as const)
          : providerState?.connectionState === 'failed'
            ? ('failed' as const)
            : ('detected' as const),
    };
  });

  const savedCredentials = await safeBillingResult(
    'savedCredentials',
    () => credentialsService.list(LOCAL_USER_ID, { isActive: true }),
    [],
  );

  const subscriptions = getSubscriptionStatuses()
    .filter((status) => providerAllowed(status.provider, excluded))
    .map((status) => ({
      provider: status.provider,
      status: status.status,
      rateLimitType: status.rateLimitType,
      resetsAt: status.resetsAt,
      resetsAtMs: status.resetsAt != null ? status.resetsAt * 1000 : undefined,
      updatedAt: status.updatedAt,
    }));

  // Only connected providers are presented for filtering and billing
  // controls. Usage rows and detected-but-unconnected CLIs stay in the
  // totals and account lists, but they are not offered as choices here.
  const availableBillingProviders = connectedBillingProviders(providerStates.values());

  return {
    ok: true,
    totalSpendUsd: spend.totalSpendUsd,
    totalSpendCents: spend.totalSpendCents,
    hasKnownSpend: spend.hasKnownSpend,
    pricingIncomplete: spend.pricingIncomplete,
    byProvider: spend.byProvider,
    byModel: spend.byModel,
    analytics,
    subscriptions,
    accounts: withDetectedCliAccounts(configuredAccounts(savedCredentials), detectedCliAccounts),
    detectedCliAccounts,
    reconciliation,
    availableBillingProviders,
    repricing,
  };
}

/** Live provider probes for the billing panel: CLI quota reports and account
 *  balances, which can be slow and are budgeted/cached separately. */
async function buildBillingLive(request: Request, forceRefresh: boolean) {
  const excluded = excludedProviders(request);
  const configs = await safeBillingResult(
    'providerConfig',
    () => getContext().providers.getConfigs(),
    {},
  );
  const active = getContext().providers.getBillingConfigs();
  const keys: Record<string, string | undefined> = {};
  for (const [name, cfg] of Object.entries(configs)) {
    if (providerAllowed(name, excluded)) keys[name] = (cfg as { apiKey?: string }).apiKey;
  }

  const cliUsageResultPromise = readLiveSource(
    'cliUsage',
    cliUsageState,
    async () => {
      const reports = await getCliUsageReports({
        githubToken: (configs as Record<string, { authToken?: string }>).copilot?.authToken,
        forceRefresh,
      });
      rememberBillingReports(active, [], reports);
      return reports;
    },
    forceRefresh,
  );
  const balancesResultPromise = readLiveSource(
    'providerBalances',
    balanceState,
    async () => {
      const balances = await getProviderBalances(keys, { forceRefresh });
      rememberBillingReports(active, balances, []);
      return balances;
    },
    forceRefresh,
  );

  const [cliUsageResult, balancesResult, koryAccountUsage] = await Promise.all([
    cliUsageResultPromise,
    balancesResultPromise,
    safeBillingResult('koryAccountUsage', () => getKoryAccountUsage(), []),
  ]);

  const rawCliUsage = cliUsageResult.value;
  const rawBalances = balancesResult.value;
  const cliUsage = filterCliUsageReports(rawCliUsage, excluded);
  const balances = rawBalances.filter((entry) => providerAllowed(entry.provider, excluded));
  const providerBalance = summarizeProviderBalances(
    balances,
    // Every provider with a configured key is a candidate for a balance probe,
    // so an unreported one is surfaced as unknown instead of silently absent.
    Object.keys(keys).filter((name) => providerAllowed(name, excluded)),
  );

  const providerStatuses = await safeBillingResult(
    'providerStatus',
    () => getContext().providers.getStatus(),
    [],
  );
  const connected = new Set(connectedBillingProviders(providerStatuses));
  const availableBillingProviders = [
    ...new Set([
      ...rawCliUsage.map((entry) => entry.provider),
      ...rawBalances.map((entry) => entry.provider),
    ]),
  ]
    .filter((provider) => provider && provider !== 'gemini' && connected.has(provider))
    .sort((a, b) => a.localeCompare(b));

  return {
    ok: true,
    remainingCents: providerBalance.availableCents,
    balanceProviders: providerBalance.providers,
    balanceCoverage: {
      unknownProviders: providerBalance.unknownProviders,
      reportedCount: providerBalance.reportedCount,
      candidateCount: providerBalance.candidateCount,
      oldestFetchedAt: providerBalance.oldestFetchedAt,
    },
    cliUsage,
    balances,
    koryAccountUsage,
    availableBillingProviders,
    sourceHealth: {
      cliUsage: cliUsageResult.health,
      providerBalances: balancesResult.health,
    },
    refreshing: cliUsageResult.refreshing || balancesResult.refreshing,
  };
}

async function billingMemory() {
  const profiles = configuredAccounts(
    await credentialsService.list(LOCAL_USER_ID, { isActive: true }),
  );
  const configs = getContext().providers.getBillingConfigs();
  const accounts = providerMemoryAccounts(configs, [...profiles, ...listAllCliAccounts()]);
  return { configs, accounts };
}

export const billingRoutes = new Elysia({ prefix: '/api/billing' })
  .get('/provider-memory', async ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    return { ok: true, accounts: (await billingMemory()).accounts };
  })
  .post('/provider-memory', async ({ request, set, body }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    const { accounts, configs } = await billingMemory();
    if (!changeProviderMemory(accounts, configs, body)) {
      set.status = 409;
      return {
        ok: false,
        error: 'Check the account, note length and latest observation, then try again.',
      };
    }
    return { ok: true };
  })
  .get('/session-costs', async ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    const excluded = excludedProviders(request);
    await safeBillingResult('repricing', () => repriceUnknownUsage(1_000), {
      scanned: 0,
      repriced: 0,
    });
    refreshPricingCatalogInBackground();
    const rows = (
      await safeBillingResult('session-costs', () => getUsageCostBreakdown(), [])
    ).filter((row) => providerAllowed(row.provider, excluded));
    // This single projection is the only source of a session price. The row
    // label and its tracked-spend card both read it, so they cannot disagree
    // about which turns were billed or at which prices. Carrying the provider
    // breakdown is cheap (one row per session/provider/model) and removes the
    // second, independently-timed read that used to feed the card.
    return { ok: true, sessions: sessionCostsPayload(rows) };
  })
  .get('/session/:sessionId', async ({ params, request, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    const excluded = excludedProviders(request);
    await safeBillingResult('repricing', () => repriceUnknownUsage(1_000), {
      scanned: 0,
      repriced: 0,
    });
    refreshPricingCatalogInBackground();
    const rows = (
      await safeBillingResult(
        'session-cost-detail',
        () => getUsageCostBreakdown(params.sessionId),
        [],
      )
    ).filter((row) => providerAllowed(row.provider, excluded));
    const summary = summarizeSessionCosts(rows)[params.sessionId] ?? null;
    return { ok: true, summary };
  })
  .get('/summary', async ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    return buildBillingSummary(request);
  })
  .get('/live', async ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    const forceRefresh = new URL(request.url).searchParams.get('refresh') === '1';
    return buildBillingLive(request, forceRefresh);
  })
  .get('/credits', async ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) throw new AuthenticationError('Unauthorized');
    const requestUrl = new URL(request.url);
    const forceRefresh = requestUrl.searchParams.get('refresh') === '1';
    const [summary, live] = await Promise.all([
      buildBillingSummary(request),
      buildBillingLive(request, forceRefresh),
    ]);
    return {
      ...summary,
      ...live,
      availableBillingProviders: [
        ...new Set([...summary.availableBillingProviders, ...live.availableBillingProviders]),
      ].sort((a, b) => a.localeCompare(b)),
    };
  });
