import { afterEach, beforeEach, expect, test } from 'bun:test';
import type { ModelDef } from '@koryphaios/shared';
import type { Provider } from '../types';
import { CatalogRefreshScheduler, refreshSharedCatalogs } from '../catalog-refresh';
import { __resetModelsDevCacheForTesting, warmModelsDevCache } from '../models-dev';
import {
  __resetOpenRouterPricingForTesting,
  getCachedOpenRouterModelPricing,
  getOpenRouterPricingCatalog,
} from '../openrouter-pricing';

const originalFetch = globalThis.fetch;
const modelsDevUrl = 'https://models.dev/api.json';
const pricingUrl = 'https://openrouter.ai/api/v1/models';
const seen: string[] = [];
const T0 = 1_700_000_000_000;
let now = T0;
let enabled = false;
let refreshCount = 0;
let scheduler: CatalogRefreshScheduler | undefined;

beforeEach(() => {
  __resetModelsDevCacheForTesting();
  __resetOpenRouterPricingForTesting();
  seen.length = 0;
  now = T0;
  enabled = false;
  refreshCount = 0;
  globalThis.fetch = (async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    seen.push(url);
    if (url === modelsDevUrl) return Response.json({});
    if (new URL(url).origin + new URL(url).pathname === pricingUrl)
      return Response.json({ data: [{ id: 'synthetic/neutral', pricing: { prompt: '0.000001', completion: '0.000002' } }] });
    throw new Error('Unexpected synthetic request');
  }) as unknown as typeof fetch;
});

afterEach(async () => {
  scheduler?.stop();
  // Also drain unexpected requests from a failing RED run before restoring the closed transport.
  if (seen.length > 0) await settleEnabledCatalogs();
  scheduler = undefined;
  globalThis.fetch = originalFetch;
  __resetModelsDevCacheForTesting();
  __resetOpenRouterPricingForTesting();
});

function setup() {
  const models: ModelDef[] = [{ id: 'neutral', name: 'neutral', provider: 'openai', contextWindow: 1, maxOutputTokens: 1 }];
  const provider = {
    name: 'openai',
    isAvailable: () => enabled,
    listModels: () => models,
  } as unknown as Provider;
  scheduler = new CatalogRefreshScheduler({
    listModelCatalogRefreshTargets: () => enabled ? [provider] : [],
    refreshModelCatalog: async () => { refreshCount++; },
  } as never, { now: () => now, random: () => 0.5 });
  return scheduler;
}

function countRegistries() {
  return {
    models: seen.filter(url => url === modelsDevUrl).length,
    prices: seen.filter(url => new URL(url).origin + new URL(url).pathname === pricingUrl).length,
  };
}

// These public consumers share the already-started request and let the
// asynchronous enrichment finish deterministically before resetting mocks.
async function settleEnabledCatalogs() {
  await Promise.all([warmModelsDevCache(), getOpenRouterPricingCatalog()]);
}

test('empty startup/catch-up ticks make zero requests; first enabled target refreshes immediately, then no-target cache remains', async () => {
  const s = setup();
  await s.__runTickForTesting();
  now += 60_000;
  await s.__runTickForTesting({ catchUp: true });
  now += 60_000;
  await s.__runTickForTesting();
  expect(seen).toEqual([]);
  expect(refreshCount).toBe(0);
  expect(s.getStatus().providers).toEqual([]);

  enabled = true;
  // Enabling just two minutes after startup must not wait for a cadence
  // advanced by the skipped zero-target ticks.
  await s.__runTickForTesting();
  expect(countRegistries()).toEqual({ models: 1, prices: 1 });
  await settleEnabledCatalogs();
  expect(countRegistries()).toEqual({ models: 1, prices: 1 });
  expect(refreshCount).toBe(1);
  const cached = getCachedOpenRouterModelPricing('synthetic/neutral');
  expect(cached).not.toBeNull();

  enabled = false;
  // Past the shared registry interval, not merely within it.
  now += 3_600_000;
  await s.__runTickForTesting();
  expect(countRegistries()).toEqual({ models: 1, prices: 1 });
  expect(s.getStatus().providers).toEqual([]);
  expect(getCachedOpenRouterModelPricing('synthetic/neutral')).toEqual(cached);
});

test('explicit shared refresh is not disabled by absence of scheduled targets', async () => {
  const s = setup();
  await s.__runTickForTesting();
  expect(seen).toEqual([]);
  refreshSharedCatalogs();
  expect(countRegistries()).toEqual({ models: 1, prices: 1 });
  await settleEnabledCatalogs();
  expect(countRegistries()).toEqual({ models: 1, prices: 1 });
  expect(refreshCount).toBe(0);
});
