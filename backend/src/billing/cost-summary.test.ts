import { describe, expect, test } from 'bun:test';
import type { CreditUsageEventRow, UsageCostBreakdownRow } from '../credit-accountant/db';
import type { ResolvedPricing } from '../pricing';
import {
  createMemoizedPricing,
  planRangeGranularity,
  summarizeBillingSpend,
  summarizeSessionCosts,
  summarizeUsageAnalytics,
} from './cost-summary';

function row(partial: Partial<UsageCostBreakdownRow>): UsageCostBreakdownRow {
  return {
    sessionId: 'session-1',
    provider: 'openai',
    model: 'gpt-5.6',
    tokensIn: 100,
    tokensOut: 50,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    knownCostUsd: 0,
    knownRows: 0,
    unknownRows: 0,
    ...partial,
  };
}

function eventRow(
  partial: Partial<CreditUsageEventRow>,
  now = 1_760_000_000_000,
): CreditUsageEventRow {
  return {
    ts: now - 30 * 60 * 1_000,
    sessionId: 'session-1',
    provider: 'openai',
    model: 'gpt-5.6',
    tokensIn: 500_000,
    tokensOut: 120_000,
    cacheReadTokens: 100_000,
    cacheWriteTokens: 0,
    cacheSavingsUsd: 0.18,
    costUsd: 2.13,
    costKnown: true,
    ...partial,
  };
}

describe('billing cost summaries', () => {
  test('treats an empty ledger as unknown rather than confirmed zero spend', () => {
    const summary = summarizeBillingSpend([]);

    expect(summary.totalSpendUsd).toBe(0);
    expect(summary.hasKnownSpend).toBe(false);
    expect(summary.pricingIncomplete).toBe(false);
  });

  test('keeps known spend while flagging later unknown-priced usage', () => {
    const summary = summarizeBillingSpend([
      row({ knownCostUsd: 1.1119, knownRows: 1 }),
      row({ model: 'gpt-new', knownCostUsd: 0, unknownRows: 1 }),
    ]);

    expect(summary.totalSpendUsd).toBeCloseTo(1.1119);
    expect(summary.totalSpendCents).toBe(111);
    expect(summary.hasKnownSpend).toBe(true);
    expect(summary.pricingIncomplete).toBe(true);
    expect(summary.byProvider[0]?.hasKnownCost).toBe(true);
    expect(summary.byProvider[0]?.pricingIncomplete).toBe(true);
  });

  test('distinguishes confirmed zero from unknown price', () => {
    const confirmedZero = summarizeBillingSpend([row({ knownRows: 1 })]);
    const unknown = summarizeBillingSpend([row({ unknownRows: 1 })]);

    expect(confirmedZero.totalSpendUsd).toBe(0);
    expect(confirmedZero.hasKnownSpend).toBe(true);
    expect(confirmedZero.pricingIncomplete).toBe(false);
    expect(unknown.totalSpendUsd).toBe(0);
    expect(unknown.hasKnownSpend).toBe(false);
    expect(unknown.pricingIncomplete).toBe(true);
  });

  test('never adds subscription usage to tracked API spend', () => {
    const rows = [
      row({
        provider: 'codex',
        model: 'unmapped-subscription-model',
        knownCostUsd: 9.99,
        knownRows: 1,
      }),
      row({ provider: 'openai', knownCostUsd: 0.4242, knownRows: 1 }),
    ];
    const billing = summarizeBillingSpend(rows);
    const sessions = summarizeSessionCosts(rows);

    expect(billing.totalSpendUsd).toBeCloseTo(0.4242);
    expect(billing.byProvider.map((provider) => provider.name)).toEqual(['openai']);
    expect(sessions['session-1']?.spendUsd).toBeCloseTo(0.4242);
    expect(sessions['session-1']?.hasSubscriptionUsage).toBe(true);
    expect(
      sessions['session-1']?.providers.find((provider) => provider.name === 'codex')?.spendUsd,
    ).toBeNull();
  });

  test('session summaries keep known spend visible when some metered usage is unpriced', () => {
    const sessions = summarizeSessionCosts([
      row({ knownCostUsd: 0.75, knownRows: 1 }),
      row({ model: 'gpt-future', unknownRows: 1 }),
    ]);

    expect(sessions['session-1']?.spendUsd).toBeCloseTo(0.75);
    expect(sessions['session-1']?.hasKnownCost).toBe(true);
    expect(sessions['session-1']?.pricingIncomplete).toBe(true);
  });

  test('computes windowed analytics with hourly/daily series, cost-by-type, and subscription rows', () => {
    const now = 1_760_000_000_000;
    const analytics = summarizeUsageAnalytics(
      [
        eventRow(
          {
            sessionId: 'session-1',
            provider: 'openai',
            model: 'gpt-6-sol',
            tokensIn: 500_000,
            tokensOut: 120_000,
            cacheReadTokens: 98_600,
            cacheSavingsUsd: 0.18,
            costUsd: 2.13,
            costKnown: true,
          },
          now,
        ),
        eventRow(
          {
            sessionId: 'session-2',
            provider: 'antigravity',
            model: 'gemini-4-argon-medium',
            tokensIn: 60_000,
            tokensOut: 28_600,
            cacheReadTokens: 0,
            cacheSavingsUsd: 0,
            costUsd: 0,
            costKnown: true,
          },
          now,
        ),
      ],
      now,
    );

    const w24 = analytics.windows['24h'];
    expect(w24.granularity).toBe('hour');
    expect(w24.series.length).toBe(24);
    expect(w24.totalSpendUsd).toBeCloseTo(2.13);
    expect(w24.sessionCount).toBe(2);
    expect(w24.totals.processedTokens).toBe(708_600);
    expect(w24.totals.cachedInputTokens).toBe(98_600);
    expect(w24.totals.uncachedInputTokens).toBe(461_400);
    expect(w24.totals.outputTokens).toBe(148_600);
    expect(w24.totals.cacheSavingsUsd).toBeCloseTo(0.18);
    expect(
      w24.costByType.inputUsd + w24.costByType.cacheReadUsd + w24.costByType.outputUsd,
    ).toBeCloseTo(2.13);

    expect(w24.byProvider.map((p) => p.name)).toEqual(['openai', 'antigravity']);
    expect(w24.byProvider[0]?.sharePercent).toBeCloseTo(100);
    expect(w24.byProvider[1]?.spendUsd).toBe(0);
    expect(w24.byProvider[1]?.subscription).toBe(true);

    expect(w24.byModel[0]?.model).toBe('gpt-6-sol');
    expect(w24.byModel[0]?.hasKnownCost).toBe(true);
    expect(w24.byModel[1]?.model).toBe('gemini-4-argon-medium');
    expect(w24.byModel[1]?.hasKnownCost).toBe(false);
    expect(w24.byModel[1]?.spendUsd).toBeNull();
  });

  test('builds an arbitrary calendar range with the same shape as a preset window', () => {
    const now = 1_760_000_000_000;
    const day = 24 * 60 * 60 * 1_000;
    const events = [
      eventRow({ sessionId: 'in-range', costUsd: 1.5, costKnown: true }, now - 3 * day),
      eventRow({ sessionId: 'too-old', costUsd: 9, costKnown: true }, now - 40 * day),
      eventRow({ sessionId: 'too-new', costUsd: 7, costKnown: true }, now + 2 * day),
    ];
    const range = { startTs: now - 10 * day, endTs: now - 1 * day };
    const analytics = summarizeUsageAnalytics(events, now, undefined, range);

    expect(analytics.range).toBeDefined();
    const custom = analytics.range!;
    expect(custom.window).toBe('custom');
    expect(custom.startTs).toBe(range.startTs);
    expect(custom.endTs).toBe(range.endTs);
    // Only the event inside the requested range is counted.
    expect(custom.totalSpendUsd).toBeCloseTo(1.5);
    expect(custom.sessionCount).toBe(1);
    // The preset windows are still computed alongside it.
    expect(analytics.windows['30d']).toBeDefined();
  });

  test('omits the custom range when none is requested', () => {
    const analytics = summarizeUsageAnalytics([], 1_760_000_000_000);
    expect(analytics.range).toBeUndefined();
  });

  test('plans hourly buckets for short ranges and daily for long ones', () => {
    const day = 24 * 60 * 60 * 1_000;
    const short = planRangeGranularity({ startTs: 0, endTs: day });
    expect(short.granularity).toBe('hour');

    const long = planRangeGranularity({ startTs: 0, endTs: 30 * day });
    expect(long.granularity).toBe('day');
    expect(long.bucketCount).toBe(30);

    // A decade stays bounded rather than producing thousands of buckets.
    const decade = planRangeGranularity({ startTs: 0, endTs: 3650 * day });
    expect(decade.bucketCount).toBeLessThanOrEqual(400);
  });
});

describe('memoized pricing resolution', () => {
  const fakePricing = (provider: string, model: string): ResolvedPricing | null => ({
    inPerM: 1,
    outPerM: 2,
    source: 'models.dev',
  });

  function countingResolver(resolve = fakePricing) {
    const calls = new Map<string, number>();
    const resolver = (provider: string, model: string) => {
      const key = `${provider}::${model}`;
      calls.set(key, (calls.get(key) ?? 0) + 1);
      return resolve(provider, model);
    };
    return { calls, resolver };
  }

  test('summarizeUsageAnalytics resolves each provider/model pair once across all windows', () => {
    const now = 1_760_000_000_000;
    const pairs: Array<Pick<CreditUsageEventRow, 'provider' | 'model' | 'costUsd' | 'costKnown'>> =
      [
        // Subscription usage exercises the API-equivalent pricing path.
        { provider: 'claude', model: 'claude-sonnet-4.5', costUsd: 0, costKnown: true },
        // Metered usage with a known cost exercises cost-by-type apportionment.
        { provider: 'openai', model: 'gpt-5.6', costUsd: 2.13, costKnown: true },
        { provider: 'google', model: 'gemini-2.5-pro', costUsd: 1.05, costKnown: true },
      ];
    const events: CreditUsageEventRow[] = Array.from({ length: 500 }, (_, index) =>
      eventRow(
        {
          ...pairs[index % pairs.length],
          // Spread events across every window (24h, 7d, 30d, 90d).
          ts: now - (index % 89) * 24 * 60 * 60 * 1_000,
          sessionId: `session-${index % 7}`,
        },
        now,
      ),
    );

    const memoRun = countingResolver();
    const memoized = summarizeUsageAnalytics(events, now, createMemoizedPricing(memoRun.resolver));
    const rawRun = countingResolver();
    const unmemoized = summarizeUsageAnalytics(events, now, rawRun.resolver);

    expect([...memoRun.calls.values()].reduce((sum, count) => sum + count, 0)).toBe(3);
    expect(memoized).toEqual(unmemoized);
  });

  test('summarizeBillingSpend resolves each subscription provider/model pair once', () => {
    const rows: UsageCostBreakdownRow[] = [
      row({ provider: 'claude', model: 'claude-sonnet-4.5' }),
      row({ provider: 'claude', model: 'claude-sonnet-4.5', tokensIn: 200 }),
      row({ provider: 'codex', model: 'gpt-5.6' }),
      row({ provider: 'codex', model: 'gpt-5.6', tokensIn: 300 }),
      row({ provider: 'grok', model: 'grok-4' }),
      // Metered rows never resolve API-equivalent pricing.
      row({ provider: 'openai', model: 'gpt-5.6', knownCostUsd: 0.5, knownRows: 1 }),
    ];

    const memoRun = countingResolver();
    const memoized = summarizeBillingSpend(rows, createMemoizedPricing(memoRun.resolver));
    const rawRun = countingResolver();
    const unmemoized = summarizeBillingSpend(rows, rawRun.resolver);

    // One resolve per distinct (apiProvider, model) pair, not per row.
    expect([...memoRun.calls.values()].reduce((sum, count) => sum + count, 0)).toBe(3);
    expect(memoized).toEqual(unmemoized);
  });
});

describe('Freebuff catalog naming and API-equivalent pricing', () => {
  test('resolves Freebuff catalog models via legacyDigests and displayName and omits $0 when unpriced', async () => {
    const {
      freebuffLegacyModelDigest,
      recordFreebuffCatalogMetadata,
      resetFreebuffModelCatalogCacheForTests,
    } = await import('../providers/freebuff-model-catalog');
    const {
      parseOpenRouterPricingCatalog,
      setCachedOpenRouterPricingCatalogForTests,
    } = await import('../providers/openrouter-pricing');

    try {
      resetFreebuffModelCatalogCacheForTests();
      const catalog = parseOpenRouterPricingCatalog({
        data: [
          {
            id: 'deepseek/deepseek-v4.1-flash',
            pricing: { prompt: '0.000001', completion: '0.000002' },
          },
          {
            id: 'upstage/solar-pro-4',
            pricing: { prompt: '0.0000005', completion: '0.0000015' },
          },
        ],
      });
      setCachedOpenRouterPricingCatalogForTests(catalog);

      recordFreebuffCatalogMetadata('freebuff/catalog-m-096e75164d', {
        displayName: 'DeepSeek V4.1 Flash Fast',
        legacyDigests: [freebuffLegacyModelDigest('deepseek/deepseek-v4.1-flash')],
      });
      recordFreebuffCatalogMetadata('freebuff/catalog-m-solar', {
        displayName: 'Solar Pro 4 Slow',
      });
      recordFreebuffCatalogMetadata('freebuff/catalog-m-unmapped', {
        displayName: 'Beam 1.0',
      });

      const rows: UsageCostBreakdownRow[] = [
        row({
          provider: 'freebuff',
          model: 'freebuff/catalog-m-096e75164d',
          tokensIn: 1_000_000,
          tokensOut: 0,
        }),
        row({
          provider: 'freebuff',
          model: 'freebuff/catalog-m-solar',
          tokensIn: 2_000_000,
          tokensOut: 0,
        }),
        row({
          provider: 'freebuff',
          model: 'freebuff/catalog-m-unmapped',
          tokensIn: 500_000,
          tokensOut: 0,
        }),
      ];

      const sessions = summarizeSessionCosts(rows);
      const fb = sessions['session-1']?.providers.find((p) => p.name === 'freebuff');
      expect(fb?.subscription).toBe(true);
      expect(fb?.apiEquivalentUsd).toBeCloseTo(2.0);

      const ds = fb?.models.find((m) => m.model === 'freebuff/catalog-m-096e75164d');
      expect(ds?.displayName).toBe('DeepSeek V4.1 Flash Fast');
      expect(ds?.apiEquivalentUsd).toBeCloseTo(1.0);

      const solar = fb?.models.find((m) => m.model === 'freebuff/catalog-m-solar');
      expect(solar?.displayName).toBe('Solar Pro 4 Slow');
      expect(solar?.apiEquivalentUsd).toBeCloseTo(1.0);

      const unmapped = fb?.models.find((m) => m.model === 'freebuff/catalog-m-unmapped');
      expect(unmapped?.displayName).toBe('Beam 1.0');
      expect(unmapped?.apiEquivalentUsd).toBeNull();
    } finally {
      resetFreebuffModelCatalogCacheForTests();
      setCachedOpenRouterPricingCatalogForTests(null);
    }
  });
});

describe('actual recorded spend vs unified API equivalent', () => {
  test('separates provider-recorded spend from custom openrouter-equivalent and devin CLI usage', () => {
    const now = 1_760_000_000_000;
    const pricing = createMemoizedPricing((provider, model): ResolvedPricing | null => {
      if (provider === 'anthropic' && model === 'claude-opus-5-5') {
        return { inPerM: 15, outPerM: 75, source: 'models.dev' };
      }
      if (provider === 'custom:banjos') {
        return { inPerM: 2, outPerM: 8, source: 'openrouter-equivalent' };
      }
      if (provider === 'openai') {
        return { inPerM: 1, outPerM: 4, source: 'models.dev' };
      }
      return null;
    });

    const sessions = summarizeSessionCosts([
      row({
        provider: 'custom:banjos',
        model: 'gpt-6.3-astra',
        costSource: 'openrouter-equivalent',
        knownCostUsd: 320.2,
        knownRows: 1,
      }),
      row({
        provider: 'devin',
        model: 'claude-opus-5-5',
        tokensIn: 100_000,
        tokensOut: 10_000,
        knownCostUsd: 6.03,
        knownRows: 1,
      }),
      row({
        provider: 'openrouter',
        model: 'gpt-5.6',
        costSource: 'provider-reported',
        knownCostUsd: 1.5,
        knownRows: 1,
      }),
    ]);

    const s1 = sessions['session-1']!;
    expect(s1.spendUsd).toBeCloseTo(1.5);
    expect(s1.apiEquivalentUsd).toBeGreaterThanOrEqual(321.7);
    expect(s1.hasApiEquivalent).toBe(true);
    expect(s1.providers.find((p) => p.name === 'devin')?.subscription).toBe(true);
    expect(s1.providers.find((p) => p.name === 'custom:banjos')?.spendUsd).toBe(0);
    expect(s1.providers.find((p) => p.name === 'custom:banjos')?.apiEquivalentUsd).toBeCloseTo(320.2);

    const analytics = summarizeUsageAnalytics(
      [
        eventRow(
          {
            provider: 'custom:banjos',
            model: 'gpt-6.3-astra',
            costSource: 'openrouter-equivalent',
            costUsd: 320.2,
            costKnown: true,
          },
          now,
        ),
        eventRow(
          {
            provider: 'devin',
            model: 'claude-opus-5-5',
            tokensIn: 100_000,
            tokensOut: 10_000,
            costUsd: 0,
            costKnown: true,
          },
          now,
        ),
        eventRow(
          {
            provider: 'openai',
            model: 'gpt-5.6',
            costSource: 'provider-reported',
            costUsd: 2.5,
            costKnown: true,
          },
          now,
        ),
      ],
      now,
      pricing,
    );

    const w24 = analytics.windows['24h'];
    expect(w24.totalSpendUsd).toBeCloseTo(2.5);
    // Unified API equivalent = 320.2 (custom:banjos) + 2.25 (devin claude-opus-5-5) + 2.5 (openai)
    expect(w24.totalApiEquivalentUsd).toBeCloseTo(324.95);
  });
});
