import { afterEach, describe, expect, test } from 'bun:test';
import { computeCostUsd, recordProviderModelPricing, resolvePricing } from './pricing';
import { __resetModelsDevCacheForTesting, warmModelsDevCache } from './providers/models-dev';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  __resetModelsDevCacheForTesting();
});

/** Load deliberately conflicting provider rates to test attribution. */
async function seedPrices(): Promise<void> {
  __resetModelsDevCacheForTesting();
  globalThis.fetch = (async () =>
    Response.json({
      unrelated: {
        models: { 'test-model': { id: 'test-model', cost: { input: 99, output: 99 } } },
      },
      openai: {
        models: {
          'test-model': { id: 'test-model', cost: { input: 2, output: 8, cache_read: 1 } },
        },
      },
      openrouter: {
        models: { 'openai/test-model': { id: 'openai/test-model', cost: { input: 3, output: 9 } } },
      },
    })) as unknown as typeof fetch;
  await warmModelsDevCache();
}

describe('provider spending provenance', () => {
  test('uses the selected provider rate ahead of the equivalent', async () => {
    await seedPrices();
    expect(
      computeCostUsd('openai', 'test-model', 1_000_000, 1_000_000, { cacheReadTokens: 500_000 }),
    ).toMatchObject({ costUsd: 9.5, source: 'models.dev' });
  });

  test('uses only OpenRouter for fallback and identifies the equivalent', async () => {
    await seedPrices();
    expect(computeCostUsd('custom:unknown', 'test-model', 1_000_000, 1_000_000)).toMatchObject({
      costUsd: 12,
      source: 'openrouter-equivalent',
    });
  });

  test('keeps missing prices unknown instead of taking another provider rate', async () => {
    await seedPrices();
    expect(resolvePricing('custom:unknown', 'not-priced')).toBeNull();
  });

  test('uses explicit USD pricing when the catalog also carries internal units', () => {
    recordProviderModelPricing('custom:0g-test', 'gpt-6.3-astra', {
      pricing: { prompt: '119079515346373', completion: '595397576731863' },
      pricing_usd: { prompt: '0.000008', completion: '0.00004', cache_write: '0.00001' },
    });
    const resolved = resolvePricing('custom:0g-test', 'gpt-6.3-astra');
    expect(resolved?.inPerM).toBeCloseTo(8);
    expect(resolved?.outPerM).toBeCloseTo(40);
    expect(resolved?.cacheWritePerM).toBeCloseTo(10);
    expect(resolved?.source).toBe('provider-rate');
    expect(computeCostUsd('custom:0g-test', 'gpt-6.3-astra', 1_000_000, 1_000_000)).toMatchObject({
      costUsd: 48,
      source: 'provider-rate',
    });
  });

  test('ignores implausible non-USD rates instead of billing them as dollars', async () => {
    await seedPrices();
    recordProviderModelPricing('custom:unknown', 'test-model', {
      pricing: { prompt: '119079515346373', completion: '595397576731863' },
    });
    expect(computeCostUsd('custom:unknown', 'test-model', 1_000_000, 1_000_000)).toMatchObject({
      costUsd: 12,
      source: 'openrouter-equivalent',
    });
  });
});
