// View model for the chat header's usage/cost popover.
//
// Every figure comes from a route the backend already serves:
//   GET /api/billing/session/:id  → this chat's spend, per provider and model
//   GET /api/billing/summary      → 24 h and 30 d analytics windows, subscription rate-limit states
//   GET /api/billing/live         → CLI quota reports and their freshness
//   GET /api/spend-caps/status    → enforced caps and the windowed spend they compare against
//
// Nothing is invented: a spend the ledger could not price stays "incomplete",
// a missing window stays absent, and a quota is shown only as reported.

import { formatUsd } from './usd';

export interface SpendModelRow {
  model: string;
  spendUsd: number | null;
  tokensIn: number;
  tokensOut: number;
  pricingIncomplete: boolean;
  subscription: boolean;
}

export interface SpendProviderRow {
  name: string;
  spendUsd: number | null;
  tokensIn: number;
  tokensOut: number;
  pricingIncomplete: boolean;
  subscription: boolean;
  models: SpendModelRow[];
}

export interface SpendBlock {
  totalUsd: number | null;
  pricingIncomplete: boolean;
  hasUsage: boolean;
  /** Usage exists, but all of it was billed through a subscription. */
  subscriptionOnly: boolean;
  providers: SpendProviderRow[];
}

export interface CapProgress {
  key: 'global_hourly' | 'global_daily';
  label: string;
  spentCents: number;
  limitCents: number;
  percent: number;
  tone: 'ok' | 'warning' | 'over';
}

export interface QuotaRow {
  key: string;
  provider: string;
  label: string;
  /** Percent of the window still available, 0–100. */
  remainingPercent: number;
  resetsAt: number | null;
  updatedAt: number | null;
}

export interface RateLimitRow {
  provider: string;
  status: string;
  window: string | null;
  resetsAt: number | null;
  updatedAt: number;
}

export interface CostOverview {
  session: SpendBlock | null;
  last24h: SpendBlock | null;
  last30d: SpendBlock | null;
  caps: { enabled: boolean; rows: CapProgress[]; perRequestCents: number | null };
  quotas: QuotaRow[];
  rateLimits: RateLimitRow[];
}

type Raw = Record<string, unknown>;

function rec(value: unknown): Raw | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : null;
}
function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}
function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function modelRow(raw: unknown): SpendModelRow | null {
  const r = rec(raw);
  const model = r && str(r.model);
  if (!r || !model) return null;
  return {
    model,
    spendUsd: num(r.spendUsd),
    tokensIn: num(r.tokensIn) ?? 0,
    tokensOut: num(r.tokensOut) ?? 0,
    pricingIncomplete: r.pricingIncomplete === true,
    subscription: r.subscription === true,
  };
}

function providerRow(raw: unknown, models: SpendModelRow[] = []): SpendProviderRow | null {
  const r = rec(raw);
  const name = r && str(r.name);
  if (!r || !name) return null;
  const own = arr(r.models)
    .map(modelRow)
    .filter((m): m is SpendModelRow => m !== null);
  return {
    name,
    spendUsd: num(r.spendUsd),
    tokensIn: num(r.tokensIn) ?? 0,
    tokensOut: num(r.tokensOut) ?? 0,
    pricingIncomplete: r.pricingIncomplete === true,
    subscription: r.subscription === true,
    models: own.length ? own : models,
  };
}

function bySpend<T extends { spendUsd: number | null; tokensIn: number; tokensOut: number }>(
  a: T,
  b: T,
): number {
  return (
    (b.spendUsd ?? -1) - (a.spendUsd ?? -1) || b.tokensIn + b.tokensOut - (a.tokensIn + a.tokensOut)
  );
}

/** `summary` of GET /api/billing/session/:id (a SessionCostSummary) or null. */
export function sessionSpendBlock(summary: unknown): SpendBlock | null {
  const r = rec(summary);
  if (!r) return null;
  const providers = arr(r.providers)
    .map((p) => providerRow(p))
    .filter((p): p is SpendProviderRow => p !== null)
    .sort(bySpend);
  return {
    totalUsd: r.hasKnownCost === false && r.hasMeteredUsage === true ? null : num(r.spendUsd),
    pricingIncomplete: r.pricingIncomplete === true,
    hasUsage: r.hasMeteredUsage === true || r.hasSubscriptionUsage === true || providers.length > 0,
    subscriptionOnly: r.hasSubscriptionUsage === true && r.hasMeteredUsage !== true,
    providers,
  };
}

/** One analytics window of GET /api/billing/summary (`analytics.windows[key]`). */
export function analyticsSpendBlock(window: unknown): SpendBlock | null {
  const w = rec(window);
  if (!w) return null;
  const models = arr(w.byModel)
    .map((raw) => {
      const r = rec(raw);
      const row = modelRow(raw);
      return row && r ? { provider: str(r.provider) ?? '', row } : null;
    })
    .filter((m): m is { provider: string; row: SpendModelRow } => m !== null);
  const providers = arr(w.byProvider)
    .map((p) => {
      const name = str(rec(p)?.name);
      return providerRow(
        p,
        models
          .filter((m) => m.provider === name)
          .map((m) => m.row)
          .sort(bySpend),
      );
    })
    .filter((p): p is SpendProviderRow => p !== null)
    .sort(bySpend);
  const totals = rec(w.totals);
  const tokens =
    num(totals?.tokens) ?? providers.reduce((sum, p) => sum + p.tokensIn + p.tokensOut, 0);
  return {
    totalUsd: w.hasKnownSpend === false && tokens > 0 ? null : num(w.totalSpendUsd),
    pricingIncomplete: w.pricingIncomplete === true,
    hasUsage: tokens > 0 || providers.length > 0,
    subscriptionOnly: providers.length > 0 && providers.every((p) => p.subscription),
    providers,
  };
}

function capTone(percent: number): CapProgress['tone'] {
  if (percent >= 100) return 'over';
  if (percent >= 80) return 'warning';
  return 'ok';
}

/** GET /api/spend-caps/status → cap progress rows. A 0 cap means "no limit". */
export function capProgress(status: unknown): CostOverview['caps'] {
  const r = rec(status);
  const caps = rec(r?.caps);
  const stats = rec(r?.globalStats);
  if (!caps) return { enabled: false, rows: [], perRequestCents: null };
  const rows: CapProgress[] = [];
  const windows: Array<[CapProgress['key'], string, string, string]> = [
    ['global_hourly', 'Hourly cap (all chats)', 'globalHourlyCents', 'hour'],
    ['global_daily', 'Daily cap (all chats)', 'globalDailyCents', 'day'],
  ];
  for (const [key, label, capKey, statKey] of windows) {
    const limitCents = num(caps[capKey]) ?? 0;
    if (limitCents <= 0) continue;
    const spentCents = num(rec(stats?.[statKey])?.totalCostCents) ?? 0;
    const percent = Math.max(0, (spentCents / limitCents) * 100);
    rows.push({ key, label, spentCents, limitCents, percent, tone: capTone(percent) });
  }
  const perRequest = num(caps.perRequestCents);
  return {
    enabled: caps.enabled === true,
    rows,
    perRequestCents: perRequest && perRequest > 0 ? perRequest : null,
  };
}

/** GET /api/billing/live → one row per reported quota window. */
export function quotaRows(live: unknown): QuotaRow[] {
  const r = rec(live);
  const updatedAt = num(rec(rec(r?.sourceHealth)?.cliUsage)?.updatedAt);
  const rows: QuotaRow[] = [];
  for (const raw of arr(r?.cliUsage)) {
    const report = rec(raw);
    const provider = str(report?.provider);
    if (!report || !provider || report.available === false) continue;
    const account = str(report.accountLabel) ?? str(report.accountEmail);
    arr(report.quotas).forEach((q, index) => {
      const quota = rec(q);
      const used = num(quota?.usedPercent);
      if (!quota || used === null) return;
      rows.push({
        key: `${provider}:${str(report.accountId) ?? account ?? ''}:${index}`,
        provider: account ? `${provider} (${account})` : provider,
        label: str(quota.label) ?? 'quota',
        remainingPercent: Math.max(0, Math.min(100, 100 - used)),
        resetsAt: num(quota.resetsAt),
        updatedAt,
      });
    });
  }
  return rows;
}

/** `subscriptions` of GET /api/billing/summary → last observed rate-limit states. */
export function rateLimitRows(summary: unknown): RateLimitRow[] {
  return arr(rec(summary)?.subscriptions)
    .map((raw) => {
      const s = rec(raw);
      const provider = str(s?.provider);
      const updatedAt = num(s?.updatedAt);
      if (!s || !provider || updatedAt === null) return null;
      return {
        provider,
        status: str(s.status) ?? 'unknown',
        window: str(s.rateLimitType),
        resetsAt: num(s.resetsAtMs),
        updatedAt,
      };
    })
    .filter((row): row is RateLimitRow => row !== null);
}

export function buildCostOverview(input: {
  sessionSummary?: unknown;
  billingSummary?: unknown;
  billingLive?: unknown;
  capsStatus?: unknown;
}): CostOverview {
  const windows = rec(rec(rec(input.billingSummary)?.analytics)?.windows);
  return {
    session: sessionSpendBlock(input.sessionSummary),
    last24h: analyticsSpendBlock(windows?.['24h']),
    last30d: analyticsSpendBlock(windows?.['30d']),
    caps: capProgress(input.capsStatus),
    quotas: quotaRows(input.billingLive),
    rateLimits: rateLimitRows(input.billingSummary),
  };
}

/** "$1.24", "$0.40+" when some usage could not be priced, "price unknown"
 *  when nothing could be. Subscription-only usage reads as "subscription". */
export function formatSpend(block: {
  totalUsd: number | null;
  pricingIncomplete: boolean;
  subscriptionOnly?: boolean;
  subscription?: boolean;
}): string {
  if (block.subscriptionOnly || (block.subscription && !block.totalUsd)) return 'subscription';
  if (block.totalUsd === null) return 'price unknown';
  return `${formatUsd(block.totalUsd)}${block.pricingIncomplete ? '+' : ''}`;
}

export function formatCents(cents: number): string {
  return formatUsd(cents / 100, 2);
}

/** "Devin 62% weekly quota left". */
export function describeQuota(row: QuotaRow): string {
  return `${row.provider} ${Math.round(row.remainingPercent)}% ${row.label.toLowerCase()} left`;
}

export function describeRateLimit(row: RateLimitRow): string {
  const window = row.window ? ` (${row.window.replace(/_/g, ' ')})` : '';
  const state =
    row.status === 'allowed'
      ? 'within limits'
      : row.status === 'allowed_warning'
        ? 'near its limit'
        : row.status === 'rejected'
          ? 'rate limited'
          : row.status;
  return `${row.provider}${window}: ${state}`;
}
