import { describe, expect, test } from 'bun:test';
import {
  byModelFromSamples,
  attachCliHistoryCoverage,
  dailyUsageFromSamples,
  normalizeProviderDailyUsage,
  filterCliUsageReports,
  applyOpenRouterEquivalentPricingFromCatalog,
  makeApiEquivalentResolver,
  windowsFromDailyUsage,
  windowsFromSamples,
  CLI_API_PROVIDER_MAP,
  CLI_QUOTA_TTL_MS,
  codexQuotaLabel,
  filterActiveQuotas,
  type CliUsageReport,
  type UsageSample,
  devinAtifFinalMetricsTokens,
} from './cli-usage';
import { SUBSCRIPTION_PROVIDERS } from '../pricing';
import { parseOpenRouterPricingCatalog } from '../providers/openrouter-pricing';

const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

function sample(ts: number, model: string, tokensIn: number, tokensOut: number): UsageSample {
  return { ts, model, tokensIn, tokensOut, cacheRead: 0 };
}

describe('CLI usage and model identity', () => {
  test('counts usage without a unique model in totals only', () => {
    const samples = [{ ...sample(NOW, 'unused', 15, 20), model: null }];
    expect(byModelFromSamples(samples, NOW)).toEqual([]);
    expect(windowsFromSamples(samples, NOW)[0]).toMatchObject({
      tokensIn: 15,
      tokensOut: 20,
      activeDays: 1,
      byModel: [],
    });
  });
});

describe('CLI daily coverage and account filter', () => {
  function report(accountId: string, samples: UsageSample[]): CliUsageReport {
    return {
      provider: 'codex',
      accountId,
      available: true,
      attribution: 'account',
      updatedAt: NOW,
      dailyUsage: dailyUsageFromSamples(samples, NOW),
      windows: windowsFromSamples(samples, NOW),
      quotas: [],
      byModel: [],
    };
  }
  test('limits local records to 30 UTC days, separates explicit zero from no record and excludes future', () => {
    const rows = [
      sample(NOW, 'model', 11, 1),
      sample(NOW - 2 * DAY, 'model', 0, 0),
      sample(NOW - 31 * DAY, 'model', 999, 0),
      sample(NOW + 1, 'model', 888, 0),
    ];
    const a = attachCliHistoryCoverage(report('a', rows));
    expect(a.historyCoverage).toMatchObject({
      source: 'local-records',
      observedDays: 2,
      supports90Days: false,
    });
    expect(a.dailyUsage).toHaveLength(30);
    expect(a.dailyUsage.at(-1)).toMatchObject({ tokens: 12, observed: true });
    expect(a.dailyUsage.at(-2)).toMatchObject({ tokens: 0, observed: false });
    expect(a.dailyUsage.at(-3)).toMatchObject({ tokens: 0, observed: true });
    expect(a.windows.find((w) => w.period === 'day')?.tokensIn).toBe(11);
    const b = attachCliHistoryCoverage(report('b', []));
    expect(b.historyCoverage).toBeUndefined();
    expect(b.dailyUsage).toEqual([]);
    expect(b.windows.find((w) => w.period === 'day')?.hasObservedUsage).toBe(false);
    expect(filterCliUsageReports([a, b], new Set())).toEqual([a, b]);
    expect(filterCliUsageReports([a, b], new Set(['codex']))).toEqual([]);
  });
  test('only contiguous actually returned provider buckets support 90 days; invalid and duplicate days are rejected', () => {
    const day = (offset: number) => new Date(NOW - offset * DAY).toISOString().slice(0, 10);
    const dailyUsage = Array.from({ length: 90 }, (_, i) => ({ date: day(i), tokens: i }));
    const daily = attachCliHistoryCoverage({
      ...report('live', []),
      usageSource: 'codex-app-server',
      dailyUsage,
    });
    expect(daily.historyCoverage?.supports90Days).toBe(true);
    const sparse = attachCliHistoryCoverage({
      ...daily,
      dailyUsage: dailyUsage.filter((d) => d.date !== day(20)),
    });
    expect(sparse.historyCoverage?.supports90Days).toBe(false);
    const invalid = normalizeProviderDailyUsage(
      [
        { date: '2023-02-31', tokens: 1 },
        { date: day(-1), tokens: 2 },
        { date: day(0), tokens: 3 },
        { date: day(0), tokens: 4 },
        { date: day(1), tokens: 0 },
      ],
      NOW,
    );
    expect(invalid).toEqual([{ date: day(1), tokens: 0, observed: true }]);
    expect(attachCliHistoryCoverage({ ...daily, attribution: 'unavailable' }).dailyUsage).toEqual(
      [],
    );
  });
});

// ── byModelFromSamples ────────────────────────────────────────────────────────

describe('byModelFromSamples', () => {
  test('aggregates tokens per model and sorts by total descending', () => {
    const samples = [
      sample(NOW - DAY, 'claude-sonnet-4-5', 1000, 500),
      sample(NOW - DAY, 'claude-sonnet-4-5', 2000, 1000),
      sample(NOW - DAY, 'claude-haiku-3-5', 100, 50),
    ];
    const result = byModelFromSamples(samples, NOW);
    expect(result).toHaveLength(2);
    expect(result[0].model).toBe('claude-sonnet-4-5');
    expect(result[0].tokensIn).toBe(3000);
    expect(result[0].tokensOut).toBe(1500);
    expect(result[1].model).toBe('claude-haiku-3-5');
    expect(result[1].tokensIn).toBe(100);
  });

  test('excludes samples older than 30 days', () => {
    const samples = [
      sample(NOW - 31 * DAY, 'claude-sonnet-4-5', 1000, 500),
      sample(NOW - DAY, 'claude-sonnet-4-5', 500, 200),
    ];
    const result = byModelFromSamples(samples, NOW);
    expect(result).toHaveLength(1);
    expect(result[0].tokensIn).toBe(500);
  });

  test('returns empty array for no samples', () => {
    const result = byModelFromSamples([], NOW);
    expect(result).toEqual([]);
  });

  test('attaches apiEquivalent and apiProvider when resolver returns them', () => {
    const samples = [sample(NOW - DAY, 'claude-sonnet-4-5', 1000, 500)];
    const resolver = (model: string) =>
      model === 'claude-sonnet-4-5'
        ? { apiEquivalent: 'claude-sonnet-4-5-20250929', apiProvider: 'anthropic' }
        : null;
    const result = byModelFromSamples(samples, NOW, resolver);
    expect(result[0].apiEquivalent).toBe('claude-sonnet-4-5-20250929');
    expect(result[0].apiProvider).toBe('anthropic');
  });

  test('omits apiEquivalent when resolver returns null', () => {
    const samples = [sample(NOW - DAY, 'unknown-model', 1000, 500)];
    const resolver = () => null;
    const result = byModelFromSamples(samples, NOW, resolver);
    expect(result[0].apiEquivalent).toBeUndefined();
    expect(result[0].apiProvider).toBeUndefined();
  });

  test('omits apiEquivalent when no resolver is provided', () => {
    const samples = [sample(NOW - DAY, 'claude-sonnet-4-5', 1000, 500)];
    const result = byModelFromSamples(samples, NOW);
    expect(result[0].apiEquivalent).toBeUndefined();
    expect(result[0].apiProvider).toBeUndefined();
  });

  test('attaches apiProvider only when resolver returns no apiEquivalent', () => {
    const samples = [sample(NOW - DAY, 'unknown-model', 1000, 500)];
    const resolver = () => ({ apiProvider: 'anthropic' });
    const result = byModelFromSamples(samples, NOW, resolver);
    expect(result[0].apiEquivalent).toBeUndefined();
    expect(result[0].apiProvider).toBe('anthropic');
  });
});

// ── CLI_API_PROVIDER_MAP ──────────────────────────────────────────────────────

describe('CLI_API_PROVIDER_MAP', () => {
  test('maps all known CLI providers to their backing API providers', () => {
    expect(CLI_API_PROVIDER_MAP['claude']).toBe('anthropic');
    expect(CLI_API_PROVIDER_MAP['codex']).toBe('openai');
    expect(CLI_API_PROVIDER_MAP['copilot']).toBe('openai');
    expect(CLI_API_PROVIDER_MAP['grok']).toBe('xai');
    expect(CLI_API_PROVIDER_MAP['antigravity']).toBe('google');
    expect(CLI_API_PROVIDER_MAP['cursor']).toBe('openai');
    expect(CLI_API_PROVIDER_MAP['devin']).toBe('devin');
    expect(CLI_API_PROVIDER_MAP['kimicode']).toBe('kimicode');
    expect(CLI_API_PROVIDER_MAP['kilocode']).toBe('kilocode');
    expect(CLI_API_PROVIDER_MAP['freebuff']).toBe('openrouter');
  });

  test('every CLI provider in the map has a non-empty value', () => {
    for (const [key, value] of Object.entries(CLI_API_PROVIDER_MAP)) {
      expect(key.length).toBeGreaterThan(0);
      expect(value.length).toBeGreaterThan(0);
    }
  });

  test('treats Freebuff as free CLI value rather than metered API spend', () => {
    expect(SUBSCRIPTION_PROVIDERS.has('freebuff')).toBe(true);
  });
});

// ── makeApiEquivalentResolver ─────────────────────────────────────────────────

describe('makeApiEquivalentResolver', () => {
  test('returns fallback apiProvider when provider catalog is unavailable', () => {
    // The 'claude' provider may not be loaded in the test environment, so
    // the resolver should fall back to CLI_API_PROVIDER_MAP['claude'].
    const resolver = makeApiEquivalentResolver('claude');
    const result = resolver('claude-sonnet-4-5');
    // In the test environment, getContext().providers may not have 'claude'
    // registered, so we expect the fallback apiProvider at minimum.
    expect(result).not.toBeNull();
    if (result) {
      expect(result.apiProvider).toBe('anthropic');
    }
  });

  test('returns null for unknown provider with no fallback', () => {
    const resolver = makeApiEquivalentResolver('nonexistent-provider-xyz');
    const result = resolver('some-model');
    // Unknown provider has no fallback in CLI_API_PROVIDER_MAP
    expect(result).toBeNull();
  });

  test('is idempotent across calls (caches model lookup)', () => {
    const resolver = makeApiEquivalentResolver('claude');
    const result1 = resolver('claude-sonnet-4-5');
    const result2 = resolver('claude-sonnet-4-5');
    expect(result1).toEqual(result2);
  });

  test('handles empty model string gracefully', () => {
    const resolver = makeApiEquivalentResolver('claude');
    const result = resolver('');
    // Should not throw; returns fallback or null
    expect(() => resolver('')).not.toThrow();
  });
});

describe('OpenRouter equivalent valuation', () => {
  test('prices a provider-native model through its canonical OpenRouter equivalent', () => {
    const report: CliUsageReport = {
      provider: 'claude',
      apiProviderName: 'anthropic',
      available: true,
      attribution: 'account' as const,
      windows: [],
      dailyUsage: [],
      quotas: [],
      byModel: [
        {
          model: 'claude-sonnet-4-5-20250929',
          tokensIn: 10_000,
          tokensOut: 1_000,
          apiEquivalent: 'claude-sonnet-4-5-20250929',
          apiProvider: 'anthropic',
        },
      ],
      updatedAt: NOW,
    };
    const catalog = parseOpenRouterPricingCatalog({
      data: [
        {
          id: 'anthropic/claude-sonnet-4.5',
          canonical_slug: 'anthropic/claude-4.5-sonnet-20250929',
          pricing: {
            prompt: '0.000003',
            completion: '0.000015',
            input_cache_read: '0.0000003',
            input_cache_write: '0.00000375',
          },
        },
      ],
    });

    applyOpenRouterEquivalentPricingFromCatalog(
      report,
      [
        {
          ...sample(NOW - DAY, 'claude-sonnet-4-5-20250929', 10_000, 1_000),
          cacheRead: 5_000,
          cacheReadIncludedInTokensIn: false,
          cacheReadEvidence: true,
        },
      ],
      NOW,
      catalog,
    );

    expect(report.apiProviderName).toBe('openrouter');
    expect(report.byModel[0]?.apiEquivalent).toBe('anthropic/claude-sonnet-4.5');
    expect(report.apiValueCoverage).toBe('full');
    expect(report.apiValueUsd).toBeCloseTo(0.0465, 10);
    expect(report.apiFreshValueUsd).toBeCloseTo(0.06, 10);
    expect(report.apiValueMinUsd).toBeCloseTo(0.0195, 10);
    expect(report.apiValueMaxUsd).toBeCloseTo(0.07125, 10);
    expect(report.apiCacheAdjustedValueUsd).toBeCloseTo(0.0465, 10);
    expect(report.cacheAccounting).toBe('provider-reported');
  });

  test('computes per-window apiValueUsd and byModel without leaking 30d totals into 24h', () => {
    const samples: UsageSample[] = [
      {
        ...sample(NOW - 10 * DAY, 'claude-sonnet-4-5-20250929', 100_000, 10_000),
        cacheRead: 90_000,
        cacheReadIncludedInTokensIn: true,
        cacheReadEvidence: true,
      },
      {
        ...sample(NOW - 2 * 3_600_000, 'claude-sonnet-4-5-20250929', 10_000, 1_000),
        cacheRead: 8_000,
        cacheReadIncludedInTokensIn: true,
        cacheReadEvidence: true,
      },
    ];
    const report: CliUsageReport = {
      provider: 'claude',
      apiProviderName: 'anthropic',
      available: true,
      attribution: 'account' as const,
      windows: windowsFromSamples(samples, NOW),
      dailyUsage: [],
      quotas: [],
      byModel: byModelFromSamples(samples, NOW),
      updatedAt: NOW,
    };
    const catalog = parseOpenRouterPricingCatalog({
      data: [
        {
          id: 'anthropic/claude-sonnet-4.5',
          canonical_slug: 'anthropic/claude-4.5-sonnet-20250929',
          pricing: {
            prompt: '0.000003',
            completion: '0.000015',
            input_cache_read: '0.0000003',
          },
        },
      ],
    });

    applyOpenRouterEquivalentPricingFromCatalog(report, samples, NOW, catalog);

    const dayWin = report.windows.find((w) => w.period === 'day');
    const monthWin = report.windows.find((w) => w.period === 'month');
    // 24h: 2,000 fresh * $3/M ($0.006) + 8,000 cache * $0.3/M ($0.0024) + 1,000 out * $15/M ($0.015) = $0.0234
    expect(dayWin?.apiValueUsd).toBeCloseTo(0.0234, 10);
    expect(dayWin?.activeDays).toBe(1);
    expect(dayWin?.byModel).toHaveLength(1);
    expect(dayWin?.byModel?.[0]?.apiValueUsd).toBeCloseTo(0.0234, 10);

    // 30d: 10d-ago sample (10k*$3/M + 90k*$0.3/M + 10k*$15/M = 0.03 + 0.027 + 0.15 = 0.207) + 0.0234 = 0.2304
    expect(monthWin?.apiValueUsd).toBeCloseTo(0.2304, 10);
    expect(monthWin?.activeDays).toBe(2);
    expect(report.apiValueUsd).toBeCloseTo(0.2304, 10);

    // Zero-token 24h window gets explicit 0, not 30d total
    const oldOnlySamples: UsageSample[] = [samples[0]!];
    const oldReport: CliUsageReport = {
      provider: 'claude',
      apiProviderName: 'anthropic',
      available: true,
      attribution: 'account' as const,
      windows: windowsFromSamples(oldOnlySamples, NOW),
      dailyUsage: [],
      quotas: [],
      byModel: byModelFromSamples(oldOnlySamples, NOW),
      updatedAt: NOW,
    };
    applyOpenRouterEquivalentPricingFromCatalog(oldReport, oldOnlySamples, NOW, catalog);
    const emptyDay = oldReport.windows.find((w) => w.period === 'day');
    expect(emptyDay?.tokensIn).toBe(0);
    expect(emptyDay?.apiValueUsd).toBe(0);
    expect(emptyDay?.byModel).toEqual([]);
  });
});

describe('windowsFromDailyUsage', () => {
  test('aligns day, week and month windows to whole UTC days ending today', () => {
    const dayKey = (offsetDays: number) =>
      new Date(NOW - offsetDays * DAY).toISOString().slice(0, 10);
    const dailyUsage = [
      { date: dayKey(0), tokens: 1 },
      { date: dayKey(1), tokens: 2 },
      { date: dayKey(6), tokens: 4 },
      { date: dayKey(7), tokens: 8 },
      { date: dayKey(29), tokens: 16 },
      { date: dayKey(30), tokens: 32 },
    ];
    const windows = windowsFromDailyUsage(dailyUsage, NOW);
    const tokens = (period: string) => windows.find((w) => w.period === period)?.tokensIn;

    expect(tokens('day')).toBe(1);
    expect(tokens('hour')).toBe(1);
    expect(tokens('week')).toBe(1 + 2 + 4);
    expect(tokens('month')).toBe(1 + 2 + 4 + 8 + 16);
    expect(windows.find((w) => w.period === 'day')?.activeDays).toBe(1);
    expect(windows.find((w) => w.period === 'week')?.activeDays).toBe(3);
  });
});

// ── Devin ATIF final_metrics ──────────────────────────────────────────────────

describe('devinAtifFinalMetricsTokens', () => {
  // Real (anonymised) ATIF-v1.7 final_metrics from local exports. On every
  // agent step cached_tokens < prompt_tokens, so cached is a SUBSET of prompt
  // — adding it again billed cache-read tokens twice.
  test('cached tokens are not added on top of prompt tokens', () => {
    expect(
      devinAtifFinalMetricsTokens({
        total_prompt_tokens: 1_822_621,
        total_completion_tokens: 11_571,
        total_cached_tokens: 1_740_260,
      }),
    ).toEqual({ tokensIn: 1_822_621, tokensOut: 11_571, cacheRead: 1_740_260 });

    expect(
      devinAtifFinalMetricsTokens({
        total_prompt_tokens: 54_834_901,
        total_completion_tokens: 164_713,
        total_cached_tokens: 51_560_074,
      }),
    ).toEqual({ tokensIn: 54_834_901, tokensOut: 164_713, cacheRead: 51_560_074 });
  });

  test('missing metrics default to zero', () => {
    expect(devinAtifFinalMetricsTokens({})).toEqual({
      tokensIn: 0,
      tokensOut: 0,
      cacheRead: 0,
    });
  });
});

describe('quota freshness and labels', () => {
  test('filterActiveQuotas drops expired windows while preserving active and timeless ones', () => {
    const active = filterActiveQuotas(
      [
        { label: '5-hour', usedPercent: 100, resetsAt: NOW - 60_000, windowMinutes: 300 },
        { label: 'weekly', usedPercent: 25, resetsAt: NOW + 60_000, windowMinutes: 10080 },
        { label: 'monthly', usedPercent: 10, resetsAt: null, windowMinutes: null },
      ],
      NOW,
    );
    expect(active).toEqual([
      { label: 'weekly', usedPercent: 25, resetsAt: NOW + 60_000, windowMinutes: 10080 },
      { label: 'monthly', usedPercent: 10, resetsAt: null, windowMinutes: null },
    ]);
  });

  test('codexQuotaLabel formats standard windows and respects fallback', () => {
    expect(codexQuotaLabel(300, 'primary')).toBe('5-hour');
    expect(codexQuotaLabel(10080, 'secondary')).toBe('weekly');
    expect(codexQuotaLabel(1440, 'primary')).toBe('24h');
    expect(codexQuotaLabel(null, 'primary')).toBe('primary');
  });

  test('CLI quota TTL stays within one minute', () => {
    expect(CLI_QUOTA_TTL_MS).toBe(60_000);
  });
});
