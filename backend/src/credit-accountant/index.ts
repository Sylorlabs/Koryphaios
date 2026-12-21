/**
 * CreditAccountant module for Koryphaios backend.
 *
 * - Usage recording: from provider stream usage_update events (logical equivalent of
 *   parsing x-anthropic-usage and OpenAI usage JSON body).
 * - 2026 multiplier logic: map models to 2026 costs; persist totals to sylorlabs.db.
 * - Polling: every 15 min reconcile with OpenAI credit_grants and GitHub Copilot metrics.
 * - API: expose local estimate vs cloud reality and highlight drift > 5%.
 */

import {
  computeCostUsd,
  costFromPricing,
  resolvePricing,
  SUBSCRIPTION_PROVIDERS,
  type ResolvedPricing,
} from '../pricing';
import {
  initCreditDb,
  getCreditDb,
  recordUsage as dbRecordUsage,
  getLocalTotals,
  getLocalTotalsByProvider,
  getLatestCloudSnapshots,
  getKoryAccountUsage,
  getUsageSamplesByProvider,
  getPromptCacheUsageSummary,
  getUsageCostBreakdown,
  getUsageEventsSince,
  getUnknownCostUsage,
  setUsageKnownCostsBatch,
  type CreditUsageEventRow,
} from './db';
import type { RunRevisionRef } from '@koryphaios/shared';
import {
  startCreditPolling,
  stopCreditPolling,
  markCreditUsage,
  type PollingConfig,
} from './polling';

const DRIFT_THRESHOLD_PERCENT = 5;

export { getModelCost2026, computeCost2026 } from './models';
export {
  initCreditDb,
  getLocalTotals,
  getLocalTotalsByProvider,
  getLatestCloudSnapshots,
  getKoryAccountUsage,
  getUsageSamplesByProvider,
  getPromptCacheUsageSummary,
  getUsageCostBreakdown,
  getUsageEventsSince,
  getCreditDbPath,
  type CreditUsageEventRow,
} from './db';
export {
  startCreditPolling,
  stopCreditPolling,
  markCreditUsage,
  type PollingConfig,
} from './polling';
export { createUsageInterceptingFetch } from './usage-interceptor';

/**
 * Record token usage and cost to sylorlabs.db.
 * Call this when a usage_update event is received (header/body interceptor equivalent).
 */
export function recordUsage(
  model: string,
  provider: string,
  tokensIn: number,
  tokensOut: number,
  attribution?: { accountId?: string; sessionId?: string; runRef?: RunRevisionRef },
  cacheUsage?: {
    reportedCostUsd?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    ttftMs?: number;
    latencyMs?: number;
  },
): void {
  if (!model.trim() || !provider.trim() || (tokensIn <= 0 && tokensOut <= 0)) return;
  const isSubscription = SUBSCRIPTION_PROVIDERS.has(provider);
  const reportedCost =
    !isSubscription &&
    typeof cacheUsage?.reportedCostUsd === 'number' &&
    Number.isFinite(cacheUsage.reportedCostUsd) &&
    cacheUsage.reportedCostUsd >= 0
      ? cacheUsage.reportedCostUsd
      : undefined;
  // Real prices: explicit provider-reported turn cost → provider-published rates
  // → models.dev live catalog → openrouter equivalent. Unpriced models record
  // cost 0 and are surfaced as "unpriced" by the billing route.
  // Subscription/auth harness usage is real usage but not metered API spend.
  const priced = isSubscription
    ? null
    : computeCostUsd(provider, model, tokensIn ?? 0, tokensOut ?? 0, cacheUsage);
  const costUsd = reportedCost ?? priced?.costUsd ?? 0;
  // Subscription usage is classified, but never counted as metered per-turn spend.
  const costKnown = isSubscription || reportedCost !== undefined || priced != null;
  const costSource = isSubscription
    ? 'subscription'
    : reportedCost !== undefined
      ? 'provider-reported'
      : (priced?.source ?? 'legacy');
  const baseline = isSubscription
    ? null
    : computeCostUsd(provider, model, tokensIn ?? 0, tokensOut ?? 0);
  const cacheSavingsUsd = baseline && priced ? baseline.costUsd - priced.costUsd : 0;
  dbRecordUsage(model, provider, tokensIn ?? 0, tokensOut ?? 0, costUsd, attribution, {
    costKnown,
    costSource,
    cacheReadTokens: cacheUsage?.cacheReadTokens,
    cacheWriteTokens: cacheUsage?.cacheWriteTokens,
    cacheSavingsUsd,
    ttftMs: cacheUsage?.ttftMs,
    latencyMs: cacheUsage?.latencyMs,
  });
  markCreditUsage();
}

/** Retry a bounded batch of historical rows after pricing catalogs improve. */
export function repriceUnknownUsage(limit = 1_000): { scanned: number; repriced: number } {
  const rows = getUnknownCostUsage(limit);
  if (rows.length === 0) return { scanned: 0, repriced: 0 };

  // Deduplicate pricing lookups by (provider, model) within the batch so 1,000
  // rows for the same unpriceable models don't re-resolve 1,000 times.
  const pricingByModel = new Map<string, ResolvedPricing | null>();
  const updates: Array<{
    id: number;
    costUsd: number;
    cacheSavingsUsd: number;
    costSource?: string;
  }> = [];

  for (const row of rows) {
    if (SUBSCRIPTION_PROVIDERS.has(row.provider)) {
      updates.push({ id: row.id, costUsd: 0, cacheSavingsUsd: 0, costSource: 'subscription' });
      continue;
    }
    const key = `${row.provider}::${row.model}`;
    let resolved = pricingByModel.get(key);
    if (resolved === undefined) {
      resolved = resolvePricing(row.provider, row.model);
      pricingByModel.set(key, resolved);
    }
    if (!resolved) continue;
    const priced = costFromPricing(resolved, row.tokensIn, row.tokensOut, {
      cacheReadTokens: row.cacheReadTokens,
      cacheWriteTokens: row.cacheWriteTokens,
    });
    const baseline = costFromPricing(resolved, row.tokensIn, row.tokensOut);
    const cacheSavingsUsd = Math.max(0, baseline.costUsd - priced.costUsd);
    updates.push({
      id: row.id,
      costUsd: priced.costUsd,
      cacheSavingsUsd,
      costSource: resolved.source,
    });
  }

  setUsageKnownCostsBatch(updates);
  return { scanned: rows.length, repriced: updates.length };
}

/**
 * Initialize the CreditAccountant: DB and optional polling.
 */
export function initCreditAccountant(dataDir: string, pollingConfig?: PollingConfig): void {
  initCreditDb(dataDir);
  if (
    pollingConfig &&
    (pollingConfig.openaiApiKey || (pollingConfig.githubEnterpriseId && pollingConfig.githubToken))
  ) {
    startCreditPolling(pollingConfig);
  }
}

// ─── Subscription quota tracking ──────────────────────────────────────────────
// Subscription providers (Claude Code, Codex, Copilot, …) are flat-rate: there is
// no per-token dollar "remaining balance" to report. Instead they expose rate-limit
// windows. We keep the latest window in memory so the billing route can surface real
// quota status for these providers instead of meaningless $0 balances.

export interface SubscriptionStatus {
  provider: string;
  /** e.g. "allowed" | "allowed_warning" | "rejected" */
  status?: string;
  /** e.g. "five_hour" */
  rateLimitType?: string;
  /** epoch seconds when the current window resets */
  resetsAt?: number;
  /** epoch ms when this status was last observed */
  updatedAt: number;
}

const subscriptionStatuses = new Map<string, SubscriptionStatus>();

/** Record a Claude Code rate-limit window observed from the CLI harness stream. */
export function recordClaudeCodeRateLimit(info: {
  status?: string;
  resetsAt?: number;
  rateLimitType?: string;
  overageStatus?: string;
}): void {
  subscriptionStatuses.set('claude', {
    provider: 'claude',
    status: info.status,
    rateLimitType: info.rateLimitType,
    resetsAt: info.resetsAt,
    updatedAt: Date.now(),
  });
}

/** Latest known subscription quota windows, for the billing/subscription route. */
export function getSubscriptionStatuses(): SubscriptionStatus[] {
  return [...subscriptionStatuses.values()];
}

/**
 * Reconciliation payload for API/UI: local estimate, cloud snapshots, drift.
 */
export function getReconciliation(): {
  localEstimate: {
    totalCostUsd: number;
    tokensIn: number;
    tokensOut: number;
    byModel: Array<{ model: string; costUsd: number; tokensIn: number; tokensOut: number }>;
  };
  cloudReality: Array<{
    source: string;
    ts: number;
    totalUsedUsd: number | null;
    totalGrantedUsd: number | null;
    totalAvailableUsd: number | null;
    payload: string;
  }>;
  driftPercent: number | null;
  highlightDrift: boolean;
} {
  const local = getLocalTotals();
  const cloud = getLatestCloudSnapshots();

  let driftPercent: number | null = null;
  const openai = cloud.find((c) => c.source === 'openai');
  if (openai && openai.totalUsedUsd != null && openai.totalUsedUsd > 0 && local.totalCostUsd >= 0) {
    driftPercent = (Math.abs(local.totalCostUsd - openai.totalUsedUsd) / openai.totalUsedUsd) * 100;
  }

  return {
    localEstimate: local,
    cloudReality: cloud,
    driftPercent,
    highlightDrift: driftPercent != null && driftPercent > DRIFT_THRESHOLD_PERCENT,
  };
}
