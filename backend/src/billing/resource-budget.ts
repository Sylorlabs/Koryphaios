import {
  getSubscriptionStatuses,
  getUsageCostBreakdown,
  type SubscriptionStatus,
} from '../credit-accountant';
import { billingIdentifier, billingAccountAlias, rememberBillingReports } from './provider-memory';
import type { ProviderConfig, ProviderRateLimitSnapshot } from '@koryphaios/shared';
import { getCliUsageReports, type CliUsageReport } from './cli-usage';
import { getProviderRateLimitSnapshots } from './rate-limits';
import { getProviderBalances, type ProviderBalance } from './provider-balances';

export type ResourceBudgetState = 'available' | 'low' | 'exhausted' | 'rate_limited' | 'unknown';

export interface ResourceBudgetEntry {
  provider: string;
  accountId?: string;
  accountLabel?: string;
  kind: 'api_balance' | 'subscription_quota';
  state: ResourceBudgetState;
  availableUsd?: number;
  usedPercent?: number;
  resetsAt?: number;
  window?: string;
  planType?: string;
  source: 'provider_api' | 'provider_cli' | 'runtime_observation';
  authoritative: true;
  observedAt: number;
  detail?: string;
}

export interface ResourceBudgetSnapshot {
  generatedAt: number;
  entries: ResourceBudgetEntry[];
  /** Real quota windows observed on provider inference responses. */
  rateLimits: ProviderRateLimitSnapshot[];
  /** Spend recorded for this chat, including whether every row had pricing. */
  sessionCost?: { sessionId: string; totalUsd: number; known: boolean; unpricedRows: number };
  limitations: string[];
  decisionPolicy: string;
}

export interface ResourceBudgetDependencies {
  getBalances?: (keys: Record<string, string | undefined>) => Promise<ProviderBalance[]>;
  getCliUsage?: (options: { githubToken?: string }) => Promise<CliUsageReport[]>;
  getSubscriptions?: () => SubscriptionStatus[];
  getRateLimits?: () => ProviderRateLimitSnapshot[];
  timeoutMs?: number;
}

const stateForQuota = (usedPercent: number): ResourceBudgetState =>
  usedPercent >= 100 ? 'exhausted' : usedPercent >= 90 ? 'low' : 'available';

const withDeadline = async <T>(work: Promise<T>, timeoutMs: number): Promise<T | undefined> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
};

/** Build the secret-free resource view agents may use for capacity decisions. */
export async function collectResourceBudgetSnapshot(
  configs: Record<string, Partial<ProviderConfig>>,
  dependencies: ResourceBudgetDependencies = {},
  sessionId?: string,
): Promise<ResourceBudgetSnapshot> {
  const timeoutMs = dependencies.timeoutMs ?? 2_200;
  const keys = Object.fromEntries(
    Object.entries(configs).map(([provider, config]) => [provider, config.apiKey]),
  );
  const limitations: string[] = [];
  const [balances, cliUsage] = await Promise.all([
    withDeadline(
      (
        dependencies.getBalances ??
        ((values) => getProviderBalances(values, { allowInference: false }))
      )(keys),
      timeoutMs,
    ),
    withDeadline(
      (dependencies.getCliUsage ?? ((options) => getCliUsageReports(options)))({
        githubToken: configs.copilot?.authToken,
      }),
      timeoutMs,
    ),
  ]);
  if (!balances)
    limitations.push(
      'API balance refresh exceeded the bounded collection window; no stale value was invented.',
    );
  if (!cliUsage)
    limitations.push(
      'CLI quota refresh exceeded the bounded collection window; no stale value was invented.',
    );

  if (!dependencies.getBalances && !dependencies.getCliUsage)
    rememberBillingReports(configs, balances ?? [], cliUsage ?? []);
  const entries: ResourceBudgetEntry[] = [];
  for (const balance of balances ?? []) {
    const cfg = configs[balance.provider];
    if (!cfg) continue;
    const plan = billingIdentifier(balance.plan, cfg);
    entries.push({
      provider: balance.provider,
      kind: 'api_balance',
      state:
        balance.availableUsd == null
          ? 'unknown'
          : balance.availableUsd <= 0
            ? 'exhausted'
            : balance.availableUsd < 1
              ? 'low'
              : 'available',
      accountLabel: billingAccountAlias(balance.provider, cfg),
      ...(plan ? { planType: plan } : {}),
      ...(balance.allowanceUsedPercent != null
        ? { usedPercent: balance.allowanceUsedPercent }
        : {}),
      ...(balance.allowanceResetsAt != null ? { resetsAt: balance.allowanceResetsAt } : {}),
      ...(balance.availableUsd == null ? {} : { availableUsd: balance.availableUsd }),
      source: 'provider_api',
      authoritative: true,
      observedAt: balance.fetchedAt,
    });
  }
  for (const report of cliUsage ?? []) {
    const cfg = configs[report.provider];
    if (!cfg || (!report.accountId && cfg.activeAccountId)) continue;
    const plan = billingIdentifier(report.planType, cfg);
    for (const quota of report.quotas) {
      entries.push({
        provider: report.provider,
        accountLabel: billingAccountAlias(report.provider, cfg, report.accountId),
        kind: 'subscription_quota',
        state: stateForQuota(quota.usedPercent),
        usedPercent: quota.usedPercent,
        ...(quota.resetsAt == null ? {} : { resetsAt: quota.resetsAt }),
        window: billingIdentifier(quota.label, cfg),
        ...(plan ? { planType: plan } : {}),
        source: 'provider_cli',
        authoritative: true,
        observedAt: report.updatedAt,
      });
    }
  }
  for (const status of (dependencies.getSubscriptions ?? getSubscriptionStatuses)()) {
    if (!dependencies.getSubscriptions && !configs[status.provider]) continue;
    const normalized = status.status?.toLowerCase();
    entries.push({
      provider: status.provider,
      kind: 'subscription_quota',
      state:
        normalized === 'rejected'
          ? 'rate_limited'
          : normalized === 'allowed_warning'
            ? 'low'
            : normalized === 'allowed'
              ? 'available'
              : 'unknown',
      ...(status.resetsAt == null ? {} : { resetsAt: status.resetsAt * 1_000 }),
      ...(status.rateLimitType ? { window: status.rateLimitType } : {}),
      source: 'runtime_observation',
      authoritative: true,
      observedAt: status.updatedAt,
      ...(status.status ? { detail: status.status } : {}),
    });
  }

  const rateLimits =
    dependencies.getRateLimits?.() ??
    getProviderRateLimitSnapshots().filter((entry) => configs[entry.provider]);
  let sessionCost: ResourceBudgetSnapshot['sessionCost'];
  if (sessionId) {
    const rows = getUsageCostBreakdown(sessionId);
    const totalUsd = rows.reduce((sum, row) => sum + row.knownCostUsd, 0);
    const unpricedRows = rows.reduce((sum, row) => sum + row.unknownRows, 0);
    sessionCost = {
      sessionId,
      totalUsd,
      known: unpricedRows === 0,
      unpricedRows,
    };
  }

  limitations.push(
    'Only provider-reported API balances and quota windows are shown. Missing providers are unknown, not zero.',
    'Account aliases match provider memory. Low means a reported wallet under $1 or a quota at least 90% used. Confirm stale observations before relying on them.',
    'Subscription dollar balances are not inferred from token usage or API-equivalent value.',
    'Rate-limit windows are captured from real inference responses; a provider with no captured window has unknown limits, not unlimited capacity.',
  );
  return {
    generatedAt: Date.now(),
    entries: entries.sort((left, right) => right.observedAt - left.observedAt),
    rateLimits,
    ...(sessionCost ? { sessionCost } : {}),
    limitations,
    decisionPolicy:
      'Check sample times and resets before using capacity. Avoid discretionary paid probes on low or exhausted accounts. Preserve explicit provider choices and ask before changing them.',
  };
}
