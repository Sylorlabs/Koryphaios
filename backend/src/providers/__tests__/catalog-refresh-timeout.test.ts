import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { ModelDef, ProviderName } from '@koryphaios/shared';
import type { Provider } from '../types';
import {
  CatalogRefreshScheduler,
  __resetCatalogRefreshForTesting,
  __setCatalogActivityForTesting,
} from '../catalog-refresh';

const T0 = 1_700_000_000_000;

/**
 * Mirrors the FakeProvider in catalog-refresh.test.ts, plus a `hang` flag
 * whose discovery promise never settles — a wedged endpoint or CLI.
 */
class FakeProvider implements Provider {
  models: ModelDef[] = [];
  refreshCount = 0;
  available = true;
  hasRefreshHook = true;
  onRefresh: (() => void) | null = null;
  hang = false;

  constructor(
    readonly name: ProviderName,
    readonly config: { disabled?: boolean } = {},
  ) {}

  isAvailable(): boolean {
    return this.available && !this.config.disabled;
  }

  listModels(): ModelDef[] {
    return this.models;
  }

  refreshModels(): Promise<void> {
    if (!this.hasRefreshHook) return Promise.resolve();
    this.refreshCount += 1;
    if (this.hang) return new Promise<void>(() => {});
    this.onRefresh?.();
    return Promise.resolve();
  }
}

function fakeRegistry(providers: FakeProvider[]) {
  const byName = new Map(providers.map((p) => [p.name, p]));
  return {
    listModelCatalogRefreshTargets(): Provider[] {
      return providers.filter((p) => p.isAvailable() && p.hasRefreshHook) as Provider[];
    },
    async refreshModelCatalog(name: ProviderName): Promise<void> {
      await byName.get(name)?.refreshModels();
    },
  };
}

function def(id: string, provider: string): ModelDef {
  return {
    id,
    name: id,
    provider: provider as ModelDef['provider'],
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsStreaming: true,
  };
}

beforeEach(() => {
  __resetCatalogRefreshForTesting();
  __setCatalogActivityForTesting(Date.now());
});

afterEach(() => {
  __resetCatalogRefreshForTesting();
});

describe('CatalogRefreshScheduler per-provider timeout', () => {
  it('counts a hung refresh as that provider\'s failure and still reaches later providers', async () => {
    const hung = new FakeProvider('anthropic');
    hung.hang = true;
    const ok = new FakeProvider('openai');
    ok.onRefresh = () => {
      ok.models = [def('gpt-5', 'openai')];
    };

    const scheduler = new CatalogRefreshScheduler(fakeRegistry([hung, ok]) as never, {
      now: () => T0,
      random: () => 0.5,
      providerRefreshTimeoutMs: { hourly: 25 },
    });

    const startedAt = Date.now();
    await scheduler.__runTickForTesting();
    // The tick must settle near the 25ms budget, not hang with the provider.
    expect(Date.now() - startedAt).toBeLessThan(5_000);

    const hungState = scheduler.getStatus().providers.find((p) => p.name === 'anthropic');
    expect(hung.refreshCount).toBe(1);
    expect(hungState?.lastOutcome).toBe('failed');
    expect(hungState?.consecutiveFailures).toBe(1);

    // No starvation: the provider queued behind the hung one still refreshed.
    const okState = scheduler.getStatus().providers.find((p) => p.name === 'openai');
    expect(ok.refreshCount).toBe(1);
    expect(okState?.lastOutcome).toBe('refreshed');
  });

  it('keeps ticking after a timed-out provider instead of wedging the tick', async () => {
    const hung = new FakeProvider('openai');
    hung.hang = true;

    const scheduler = new CatalogRefreshScheduler(fakeRegistry([hung]) as never, {
      now: () => T0,
      random: () => 0.5,
      providerRefreshTimeoutMs: { hourly: 25 },
    });

    await scheduler.__runTickForTesting();
    expect(scheduler.getStatus().tickCount).toBe(1);

    // tickInFlight must have been released: a second tick runs to completion.
    await scheduler.__runTickForTesting();
    expect(scheduler.getStatus().tickCount).toBe(2);
  });
});
