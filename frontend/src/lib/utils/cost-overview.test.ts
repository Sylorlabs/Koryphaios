import { describe, expect, it } from 'vitest';
import {
  buildCostOverview,
  capProgress,
  describeQuota,
  describeRateLimit,
  formatSpend,
  quotaRows,
  sessionSpendBlock,
} from './cost-overview';
import { formatAgo } from './relative-time';

const sessionSummary = {
  spendUsd: 0.42,
  spendCents: 42,
  hasKnownCost: true,
  pricingIncomplete: true,
  hasMeteredUsage: true,
  hasSubscriptionUsage: false,
  providers: [
    {
      name: 'openai',
      spendUsd: 0.1,
      tokensIn: 10,
      tokensOut: 5,
      pricingIncomplete: false,
      subscription: false,
      models: [{ model: 'gpt-5', spendUsd: 0.1, tokensIn: 10, tokensOut: 5 }],
    },
    {
      name: 'anthropic',
      spendUsd: 0.32,
      tokensIn: 100,
      tokensOut: 50,
      pricingIncomplete: true,
      subscription: false,
      models: [{ model: 'claude-x', spendUsd: 0.32, tokensIn: 100, tokensOut: 50 }],
    },
  ],
};

const billingSummary = {
  ok: true,
  analytics: {
    windows: {
      '24h': {
        totalSpendUsd: 1.5,
        hasKnownSpend: true,
        pricingIncomplete: false,
        totals: { tokens: 300 },
        byProvider: [
          { name: 'openai', spendUsd: 1.5, tokensIn: 200, tokensOut: 100, subscription: false },
        ],
        byModel: [
          { model: 'gpt-5', provider: 'openai', spendUsd: 1.5, tokensIn: 200, tokensOut: 100 },
        ],
      },
      '30d': {
        totalSpendUsd: 0,
        hasKnownSpend: false,
        pricingIncomplete: true,
        totals: { tokens: 900 },
        byProvider: [
          { name: 'claude', spendUsd: null, tokensIn: 600, tokensOut: 300, subscription: true },
        ],
        byModel: [],
      },
    },
  },
  subscriptions: [
    {
      provider: 'claude',
      status: 'allowed_warning',
      rateLimitType: 'five_hour',
      resetsAtMs: 5,
      updatedAt: 1_000,
    },
  ],
};

const live = {
  ok: true,
  cliUsage: [
    {
      provider: 'devin',
      available: true,
      quotas: [
        { label: 'Weekly quota', usedPercent: 38, resetsAt: 9, windowMinutes: null },
        { label: 'Daily quota', usedPercent: 120, resetsAt: null, windowMinutes: null },
      ],
    },
    { provider: 'codex', available: false, quotas: [{ label: 'x', usedPercent: 1 }] },
  ],
  sourceHealth: { cliUsage: { status: 'fresh', updatedAt: 60_000 } },
};

const capsStatus = {
  ok: true,
  caps: { enabled: true, globalHourlyCents: 0, globalDailyCents: 1000, perRequestCents: 50 },
  globalStats: {
    hour: { totalCostCents: 10 },
    day: { totalCostCents: 850 },
    month: { totalCostCents: 9000 },
  },
};

describe('cost overview', () => {
  it('builds this chat, 24 h and 30 d spend with provider and model rows', () => {
    const view = buildCostOverview({
      sessionSummary,
      billingSummary,
      billingLive: live,
      capsStatus,
    });
    expect(view.session?.providers.map((p) => p.name)).toEqual(['anthropic', 'openai']);
    expect(formatSpend(view.session!)).toBe('$0.42+');
    expect(view.last24h?.providers[0].models.map((m) => m.model)).toEqual(['gpt-5']);
    expect(formatSpend(view.last24h!)).toBe('$1.5');
    // Subscription-only usage is never shown as $0 or as a guessed price.
    expect(view.last30d?.subscriptionOnly).toBe(true);
    expect(formatSpend(view.last30d!)).toBe('subscription');
  });

  it('reports unknown when metered usage had no price', () => {
    const block = sessionSpendBlock({ ...sessionSummary, hasKnownCost: false, spendUsd: 0 });
    expect(block?.totalUsd).toBeNull();
    expect(formatSpend(block!)).toBe('price unknown');
    expect(sessionSpendBlock(null)).toBeNull();
  });

  it('shows cap progress only for caps that are set', () => {
    const caps = capProgress(capsStatus);
    expect(caps.enabled).toBe(true);
    expect(caps.rows).toEqual([
      {
        key: 'global_daily',
        label: 'Daily cap (all chats)',
        spentCents: 850,
        limitCents: 1000,
        percent: 85,
        tone: 'warning',
      },
    ]);
    expect(caps.perRequestCents).toBe(50);
    expect(capProgress(undefined)).toEqual({ enabled: false, rows: [], perRequestCents: null });
  });

  it('turns quota reports into remaining-percent rows with freshness', () => {
    const rows = quotaRows(live);
    expect(rows).toHaveLength(2);
    expect(describeQuota(rows[0])).toBe('devin 62% weekly quota left');
    expect(rows[1].remainingPercent).toBe(0);
    expect(rows[0].updatedAt).toBe(60_000);
    expect(`${describeQuota(rows[0])} · ${formatAgo(rows[0].updatedAt, 60_000 + 5 * 60_000)}`).toBe(
      'devin 62% weekly quota left · 5 min ago',
    );
  });

  it('describes subscription rate-limit states', () => {
    const view = buildCostOverview({ billingSummary });
    expect(describeRateLimit(view.rateLimits[0])).toBe('claude (five hour): near its limit');
  });
});

describe('formatAgo', () => {
  it('never fakes an age', () => {
    expect(formatAgo(null, 0)).toBe('never');
    expect(formatAgo(10_000, 5_000)).toBe('just now');
    expect(formatAgo(0 + 1, 1 + 50_000)).toBe('1 min ago');
    expect(formatAgo(1, 1 + 3 * 3_600_000)).toBe('3 h ago');
    expect(formatAgo(1, 1 + 72 * 3_600_000)).toBe('3 d ago');
  });
});
