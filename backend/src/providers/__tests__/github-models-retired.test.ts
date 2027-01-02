import { afterEach, expect, test } from 'bun:test';
import { providerSupport, isValidProvider, getProviderManifestEntry, type ProviderConfig } from '@koryphaios/shared';
import { GitHubModelsProvider } from '../github-models';
import { verifyGitHubModelsCatalog } from '../verification-probes';
import { createProviderInstance } from '../provider-factory';
import { ProviderRegistry } from '../registry';
import { unavailableProviderReason } from '../provider-taxonomy';
import { saveProviderAccountCredentials } from '../provider-accounts';
import type { Provider, ProviderEvent } from '../types';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

test('retired provider identity preserved, Copilot independent, no direct/legacy SDK calls', async () => {
  let calls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error('Unexpected request'); }) as typeof fetch;
  const config: ProviderConfig = { name: 'github-models', apiKey: 'synthetic-key', disabled: false, selectedModels: ['old-model'] };
  expect(isValidProvider('github-models')).toBe(true);
  expect(getProviderManifestEntry('github-models')?.envKeys).toEqual([]);
  expect(providerSupport('github-models')).toMatchObject({ tier: 'unavailable', capabilities: [] });
  expect(providerSupport('copilot').tier).not.toBe('unavailable');
  expect(unavailableProviderReason('copilot')).toBeUndefined();
  expect(createProviderInstance('github-models', config, new Set())).toBeNull();
  const provider = new GitHubModelsProvider(config);
  expect(provider.isAvailable()).toBe(false);
  expect(provider.listModels()).toEqual([]);
  expect(await provider.refreshModels()).toBeUndefined();
  expect(provider.getModelCapabilityCatalog(config)).toEqual({ state: 'unavailable', models: [] });
  expect(await verifyGitHubModelsCatalog('synthetic-key')).toMatchObject({ success: false, error: expect.stringContaining('retired') });
  const events: ProviderEvent[] = [];
  for await (const event of provider.streamResponse({ model: 'old-model', messages: [], systemPrompt: '' })) events.push(event);
  expect(events).toEqual([{ type: 'error', error: expect.stringContaining('retired') }]);
  expect(config.selectedModels).toEqual(['old-model']);
  expect(config.apiKey).toBe('synthetic-key');
  expect(calls).toBe(0);
});

test('stale adapter, token and cached model cannot re-open new setup or dispatch', async () => {
  let calls = 0;
  let staleCalls = 0;
  globalThis.fetch = (async () => { calls++; throw new Error('Unexpected request'); }) as typeof fetch;
  const registry = new ProviderRegistry();
  const config: ProviderConfig = { name: 'github-models', apiKey: 'synthetic-key', disabled: false, selectedModels: ['old-model'] };
  const stale: Provider = { name: 'github-models', config,
    isAvailable: () => { staleCalls++; return true; },
    listModels: () => { staleCalls++; return []; },
    refreshModels: async () => { staleCalls++; },
    streamResponse: async function* () { staleCalls++; },
  };
  const memory = registry as unknown as { providers: Map<string, Provider>; providerConfigs: Map<string, ProviderConfig> };
  memory.providers.set('github-models', stale);
  memory.providerConfigs.set('github-models', config);
  expect(registry.get('github-models')).toBeUndefined();
  expect(registry.resolveExactProvider('old-model', 'github-models')).toBeUndefined();
  expect(registry.resolveProvider('old-model', 'github-models')).toBeUndefined();
  const status = registry.getStatus({ refreshModels: true }).find(row => row.name === 'github-models');
  expect(status).toMatchObject({ configurationBlocked: true, authenticated: false, adapterAvailable: false,
    connectionState: 'unavailable', supportsApiKey: false, models: [], allAvailableModels: [],
    error: expect.stringContaining('retired') });
  expect(await registry.verifyConnection('github-models', { apiKey: 'replacement' })).toMatchObject({ success: false, error: expect.stringContaining('retired') });
  expect(await registry.setCredentials('github-models', { apiKey: 'replacement' })).toMatchObject({ success: false, error: expect.stringContaining('retired') });
  expect(registry.refreshProvider('github-models')).toMatchObject({ success: false, error: expect.stringContaining('retired') });
  await expect(saveProviderAccountCredentials({ provider: 'github-models', apiKey: 'replacement' })).rejects.toThrow('retired');
  expect(await registry.bindProviderAccount(stale, 'old-account')).toBeUndefined();
  const events: ProviderEvent[] = [];
  for await (const event of registry.executeWithRetry({ model: 'old-model', messages: [], systemPrompt: '' }, 'github-models')) events.push(event);
  expect(events).toEqual([{ type: 'error', error: expect.stringContaining('retired'), errorTransient: false }]);
  expect(config.selectedModels).toEqual(['old-model']);
  expect(config.apiKey).toBe('synthetic-key');
  expect(staleCalls).toBe(0);
  expect(calls).toBe(0);
});
