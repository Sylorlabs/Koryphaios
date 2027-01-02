import { describe, expect, it } from 'vitest';
import {
  buildUsageChartGeometry,
  deriveUsageWindowView,
  filterToConnectedProviders,
  formatProbeAge,
  isConnectedProviderStatus,
} from './usage-analytics';

describe('usage-analytics', () => {
  it('synthesizes T3-style usage analytics from legacy billingCredits and cliUsage', () => {
    const now = 1_760_000_000_000;
    const credits = {
      ok: true,
      totalSpendCents: 213,
      hasKnownSpend: true,
      byProvider: [
        {
          name: 'openai',
          tokensIn: 500_000,
          tokensOut: 120_000,
          spendCents: 213,
          subscription: false,
          models: [
            {
              model: 'gpt-6-sol',
              tokensIn: 500_000,
              tokensOut: 120_000,
              spendCents: 213,
              hasKnownCost: true,
            },
          ],
        },
      ],
      cliUsage: [
        {
          provider: 'antigravity',
          windows: [{ period: '24h', tokensIn: 60_000, tokensOut: 28_600 }],
          byModel: [
            { model: 'gemini-4-argon-trial', tokensIn: 40_000, tokensOut: 19_000 },
            { model: 'gemini-4-argon-medium', tokensIn: 20_000, tokensOut: 9_500 },
          ],
        },
      ],
    };

    const view = deriveUsageWindowView(credits, '24h', 'all', now);

    expect(view.totalSpendUsd).toBeCloseTo(2.13);
    expect(view.totalApiEquivalentUsd).toBeCloseTo(2.13);
    expect(view.totals.processedTokens).toBe(708_600);
    expect(view.byProvider.map((p) => p.name)).toEqual(['openai', 'antigravity']);
    expect(view.byProvider[0]?.sharePercent).toBeCloseTo(100);
    expect(view.byProvider[1]?.spendUsd).toBe(0);
    expect(view.byModel.map((m) => m.model)).toEqual([
      'gpt-6-sol',
      'gemini-4-argon-trial',
      'gemini-4-argon-medium',
    ]);
    expect(view.byModel[0]?.hasKnownCost).toBe(true);
    expect(view.byModel[1]?.hasKnownCost).toBe(false);
    expect(
      view.costByType.inputUsd + view.costByType.cacheReadUsd + view.costByType.outputUsd,
    ).toBeCloseTo(2.13);
  });

  it('does not mislabel a monthly CLI token or estimate total as 90 days', () => {
    const credits = {
      cliUsage: [
        {
          provider: 'codex',
          accountId: 'a',
          apiValueUsd: 42,
          windows: [{ period: 'month', tokensIn: 1000, tokensOut: 100, apiValueUsd: 42 }],
        },
      ],
    };
    const month = deriveUsageWindowView(credits, '30d');
    expect(month.byProvider.find((p) => p.name === 'codex')?.tokens).toBe(1100);
    const ninety = deriveUsageWindowView(credits, '90d');
    expect(ninety.byProvider.find((p) => p.name === 'codex')).toBeUndefined();
    expect(ninety.totalApiEquivalentUsd).toBe(0);
    expect(
      deriveUsageWindowView(credits, '7d').byProvider.find((p) => p.name === 'codex'),
    ).toBeUndefined();
  });

  it('builds smooth monotone cubic spline geometry from real timestamped series', () => {
    const now = 1_760_000_000_000;
    const view = deriveUsageWindowView(
      {
        analytics: {
          windows: {
            '24h': {
              series: [
                { ts: now - 7200000, costUsd: 0.2 },
                { ts: now - 3600000, costUsd: 1.38 },
                { ts: now, costUsd: 0.4 },
              ],
            },
          },
        },
      },
      '24h',
      'all',
      now,
    );
    const chart = buildUsageChartGeometry(view.series, 'cost');
    expect(chart.yTicks).toHaveLength(4);
    expect(chart.yTicks[0]?.label).toBe('$1.50');
    expect(chart.yTicks[3]?.label).toBe('0');
    expect(chart.linePath).toContain('M ');
    expect(chart.linePath).toContain(' C ');
    expect(chart.areaPath).toContain(' Z');
  });

  it('keeps real aggregate totals without inventing timestamped buckets or leaking all-provider history into a filter', () => {
    const now = 1_760_000_000_000;
    const totalsOnly = deriveUsageWindowView(
      { byProvider: [{ name: 'openai', tokensIn: 300000, tokensOut: 80000, spendUsd: 1.38 }] },
      '24h',
      'all',
      now,
    );
    expect(totalsOnly.totalSpendUsd).toBe(1.38);
    expect(totalsOnly.series).toEqual([]);
    const filtered = deriveUsageWindowView(
      { analytics: { windows: { '24h': { series: [{ ts: now, costUsd: 3.1, tokens: 123 }] } } } },
      '24h',
      'openai',
      now,
    );
    expect(filtered.series).toEqual([]);
  });

  it('factors CLI subscription API equivalents into totalApiEquivalentUsd without adding to totalSpendUsd', () => {
    const now = 1_760_000_000_000;
    const view = deriveUsageWindowView(
      {
        byProvider: [
          {
            name: 'openai',
            tokensIn: 100_000,
            tokensOut: 50_000,
            spendUsd: 1.5,
            apiEquivalentUsd: 1.5,
            subscription: false,
            models: [],
          },
          {
            name: 'custom:banjos',
            tokensIn: 500_000,
            tokensOut: 100_000,
            spendUsd: 0,
            apiEquivalentUsd: 120.5,
            subscription: false,
            models: [],
          },
        ],
        cliUsage: [
          {
            provider: 'claude',
            apiValueUsd: 500.25,
            windows: [{ period: '24h', tokensIn: 1_000_000, tokensOut: 200_000 }],
            byModel: [],
          },
        ],
      },
      '24h',
      'all',
      now,
    );

    expect(view.totalSpendUsd).toBeCloseTo(1.5);
    expect(view.totalApiEquivalentUsd).toBeCloseTo(622.25);
  });

  it('omits zero-token CLI providers in Past 24h instead of leaking 30d totals and sessions', () => {
    const now = Date.UTC(2026, 11, 21, 18, 0, 0);
    const view = deriveUsageWindowView(
      {
        analytics: {
          windows: {
            '24h': {
              startTs: now - 24 * 3_600_000,
              endTs: now,
              sessionCount: 3,
              byProvider: [
                {
                  name: 'antigravity',
                  sessionCount: 3,
                  spendUsd: 0,
                  apiEquivalentUsd: 1.2,
                  sharePercent: 0,
                  tokenSharePercent: 100,
                  tokens: 150_000,
                  tokensIn: 120_000,
                  tokensOut: 30_000,
                  cacheReadTokens: 0,
                  hasKnownCost: true,
                  pricingIncomplete: false,
                  subscription: true,
                },
              ],
              byModel: [],
              totals: { processedTokens: 150_000, cachedInputTokens: 0, outputTokens: 30_000 },
              series: [],
            },
          },
        },
        cliUsage: [
          {
            provider: 'claude',
            apiValueUsd: 7019.59,
            windows: [
              {
                period: 'day',
                tokensIn: 0,
                tokensOut: 0,
                cacheRead: 0,
                activeDays: 0,
                apiValueUsd: 0,
                byModel: [],
              },
              {
                period: 'month',
                tokensIn: 50_000_000,
                tokensOut: 2_000_000,
                cacheRead: 45_000_000,
                activeDays: 15,
                apiValueUsd: 7019.59,
              },
            ],
            dailyUsage: Array.from({ length: 15 }, (_, i) => ({
              date: new Date(now - (i + 3) * 86_400_000).toISOString().slice(0, 10),
              tokens: 1_000_000,
            })),
            byModel: [
              {
                model: 'claude-sonnet-4-5',
                tokensIn: 50_000_000,
                tokensOut: 2_000_000,
                apiValueUsd: 7019.59,
              },
            ],
          },
        ],
      },
      '24h',
      'all',
      now,
    );

    expect(view.byProvider.map((p) => p.name)).toEqual(['antigravity']);
    expect(view.byModel).toEqual([]);
    expect(view.totalApiEquivalentUsd).toBeCloseTo(1.2);
    expect(view.sessionCount).toBe(3);
  });

  it('uses per-window CLI apiValueUsd, activeDays, and byModel instead of 30d aggregates', () => {
    const now = Date.UTC(2026, 11, 21, 18, 0, 0);
    const view = deriveUsageWindowView(
      {
        cliUsage: [
          {
            provider: 'claude',
            apiValueUsd: 700,
            windows: [
              {
                period: 'day',
                tokensIn: 10_000,
                tokensOut: 1_000,
                cacheRead: 8_000,
                activeDays: 1,
                apiValueUsd: 0.25,
                byModel: [
                  {
                    model: 'claude-sonnet-4-5',
                    tokensIn: 10_000,
                    tokensOut: 1_000,
                    apiValueUsd: 0.25,
                  },
                ],
              },
              {
                period: 'month',
                tokensIn: 5_000_000,
                tokensOut: 500_000,
                cacheRead: 4_000_000,
                activeDays: 15,
                apiValueUsd: 700,
              },
            ],
            dailyUsage: Array.from({ length: 15 }, (_, i) => ({
              date: new Date(now - i * 86_400_000).toISOString().slice(0, 10),
              tokens: 50_000,
            })),
            byModel: [
              {
                model: 'claude-sonnet-4-5',
                tokensIn: 3_000_000,
                tokensOut: 300_000,
                apiValueUsd: 400,
              },
              {
                model: 'claude-opus-4-5',
                tokensIn: 2_000_000,
                tokensOut: 200_000,
                apiValueUsd: 300,
              },
            ],
          },
        ],
      },
      '24h',
      'all',
      now,
    );

    expect(view.byProvider).toHaveLength(1);
    expect(view.byProvider[0]?.apiEquivalentUsd).toBeCloseTo(0.25);
    expect(view.byProvider[0]?.sessionCount).toBe(1);
    expect(view.totalApiEquivalentUsd).toBeCloseTo(0.25);
    expect(view.byModel.map((m) => m.model)).toEqual(['claude-sonnet-4-5']);
    expect(view.byModel[0]?.tokens).toBe(11_000);
    expect(view.byModel[0]?.apiEquivalentUsd).toBeCloseTo(0.25);
  });
});

describe('connected provider filter', () => {
  it('treats verified providers and catalog-confirmed custom providers as connected', () => {
    expect(isConnectedProviderStatus({ name: 'openai', connectionState: 'verified' })).toBe(true);
    expect(
      isConnectedProviderStatus({
        name: 'custom:banjos',
        connectionState: 'detected',
        verificationScope: 'catalog',
      }),
    ).toBe(true);
    expect(
      isConnectedProviderStatus({
        name: 'openai',
        connectionState: 'detected',
        verificationScope: 'catalog',
      }),
    ).toBe(false);
    expect(
      isConnectedProviderStatus({
        name: 'custom:banjos',
        connectionState: 'detected',
        verificationScope: 'credential',
      }),
    ).toBe(false);
    expect(isConnectedProviderStatus({ name: 'openai', connectionState: 'failed' })).toBe(false);
  });

  it('keeps only connected candidates and drops stale payload names', () => {
    const statuses = [
      { name: 'anthropic', connectionState: 'verified' },
      { name: 'custom:banjos', connectionState: 'detected', verificationScope: 'catalog' },
      { name: 'devin', connectionState: 'detected' },
      { name: 'gemini', connectionState: 'verified' },
    ];
    expect(
      filterToConnectedProviders(
        ['100millionseek', 'anthropic', 'custom:banjos', 'devin', 'gemini', 'anthropic'],
        statuses,
      ),
    ).toEqual(['anthropic', 'custom:banjos']);
  });
});

describe('formatProbeAge', () => {
  const now = 1_760_000_000_000;

  it('never presents an unprobed figure as fresh', () => {
    expect(formatProbeAge(null, now)).toBe('never probed');
    expect(formatProbeAge(undefined, now)).toBe('never probed');
  });

  it('scales the age from seconds to days', () => {
    expect(formatProbeAge(now - 5_000, now)).toBe('probed 5s ago');
    expect(formatProbeAge(now - 3 * 60_000, now)).toBe('probed 3m ago');
    expect(formatProbeAge(now - 5 * 3_600_000, now)).toBe('probed 5h ago');
    expect(formatProbeAge(now - 3 * 86_400_000, now)).toBe('probed 3d ago');
  });
});
