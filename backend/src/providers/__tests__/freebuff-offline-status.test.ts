import { describe, expect, test } from 'bun:test';
import { FreebuffProvider } from '../freebuff-cli';
import { ModelCatalogMemory } from '../model-catalog-memory';
import { assembleProviderStatus, type ProviderStatusHost } from '../provider-status';
import type { ModelDef, ProviderConfig, ProviderName } from '@koryphaios/shared';
import type { Provider } from '../types';

const CACHED_FREEBUFF_MODEL: ModelDef = {
  id: 'freebuff/catalog-m-demo',
  apiModelId: 'freebuff/catalog-m-demo',
  name: 'Freebuff Demo Model',
  provider: 'freebuff',
  contextWindow: 200_000,
  maxOutputTokens: 16_384,
  costPerMInputTokens: 0,
  costPerMOutputTokens: 0,
  canReason: true,
  supportsAttachments: true,
  tier: 'flagship',
};

describe('Freebuff offline reason and cached catalog persistence', () => {
  test('reports plain-language offline reasons for starting runtime, stopped Docker, and sign-out', () => {
    const baseConfig: ProviderConfig = {
      name: 'freebuff',
      baseUrl: '',
      disabled: false,
      authToken: 'cli:freebuff:detected',
    };

    const signedOut = new FreebuffProvider(baseConfig, {
      discoverAccounts: () => [],
      findBinary: () => '/usr/local/bin/freebuff',
      runtimeStatus: () => ({ available: false, kind: 'unavailable', reason: 'not checked' }),
    });
    expect(signedOut.getOfflineReason()).toContain('signed out');

    const starting = new FreebuffProvider(baseConfig, {
      discoverAccounts: () => [
        {
          id: 'cli:freebuff:default',
          label: 'Default',
          profileDir: '/tmp',
          authToken: 'synthetic',
          fingerprintId: 'fp',
        },
      ],
      findBinary: () => '/usr/local/bin/freebuff',
      runtimeStatus: () => ({
        available: false,
        kind: 'unavailable',
        reason: 'Freebuff isolated runtime has not been checked yet',
      }),
    });
    // Use a profileDir that actually has credentials.json? Let's point to a real temp dir or test runtime check.
    // Since /tmp has no credentials.json, it reports missing binary/login file first.
    expect(starting.getOfflineReason()).toContain('login file was not found');
  });

  test('reports Docker-off and starting-up messages when login and binary exist', () => {
    const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
    const { tmpdir } = require('node:os');
    const { join } = require('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'freebuff-offline-'));
    try {
      writeFileSync(join(dir, 'credentials.json'), '{}');
      const baseConfig: ProviderConfig = {
        name: 'freebuff',
        baseUrl: '',
        disabled: false,
        authToken: 'cli:freebuff:detected',
      };
      const account = {
        id: 'cli:freebuff:default',
        label: 'Default',
        profileDir: dir,
        authToken: 'synthetic',
        fingerprintId: 'fp',
      };

      const starting = new FreebuffProvider(baseConfig, {
        discoverAccounts: () => [account],
        findBinary: () => '/usr/local/bin/freebuff',
        runtimeStatus: () => ({
          available: false,
          kind: 'unavailable',
          reason: 'Freebuff isolated runtime has not been checked yet',
        }),
      });
      expect(starting.getOfflineReason()).toBe('Freebuff runtime is starting up…');

      const dockerOff = new FreebuffProvider(baseConfig, {
        discoverAccounts: () => [account],
        findBinary: () => '/usr/local/bin/freebuff',
        runtimeStatus: () => ({
          available: false,
          kind: 'unavailable',
          reason: 'Freebuff could not prepare its isolated Linux runtime. Make sure Docker is running.',
        }),
      });
      expect(dockerOff.getOfflineReason()).toContain('Docker');

      const online = new FreebuffProvider(baseConfig, {
        discoverAccounts: () => [account],
        findBinary: () => '/usr/local/bin/freebuff',
        runtimeStatus: () => ({ available: true, kind: 'docker', version: '0.2.36' }),
      });
      expect(online.getOfflineReason()).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('assembleProviderStatus preserves cached Freebuff models and exposes offlineReason when runtime is off', () => {
    const catalogMemory = new ModelCatalogMemory();
    catalogMemory.resolve('freebuff', [CACHED_FREEBUFF_MODEL]);

    const offlineProvider = {
      name: 'freebuff',
      config: { name: 'freebuff', baseUrl: '', disabled: false },
      isAvailable: () => false,
      listModels: () => [],
      getOfflineReason: () =>
        'Freebuff is offline — Docker isn’t running. Start Docker or Colima to use Freebuff.',
    } as unknown as Provider;

    const host: ProviderStatusHost = {
      providers: new Map<ProviderName, Provider>([['freebuff', offlineProvider]]),
      providerConfigs: new Map<ProviderName, ProviderConfig>([
        ['freebuff', { name: 'freebuff', baseUrl: '', disabled: false }],
      ]),
      verificationRecords: new Map([
        [
          'freebuff',
          {
            state: 'failed',
            checkedAt: Date.now(),
            scope: 'account',
            error: 'Freebuff could not prepare its isolated Linux runtime. Make sure Docker is running.',
          },
        ],
      ]),
      customProviderIds: new Set(),
      acpAgentIds: new Set(),
      autoDetectedSources: new Map(),
      catalogMemory,
      visibleProviderNames: () => ['freebuff'],
      authModeFor: () => 'cli_session',
      isCircuitOpen: () => false,
      hasBedrockEnvironment: () => false,
    };

    const [entry] = assembleProviderStatus(host);
    expect(entry.enabled).toBe(true);
    expect(entry.adapterAvailable).toBe(false);
    expect(entry.offlineReason).toContain('Docker');
    expect(entry.models).toEqual(['freebuff/catalog-m-demo']);
    expect(entry.allAvailableModels.map((m) => m.id)).toEqual(['freebuff/catalog-m-demo']);
  });

  test('assembleProviderStatus still hides cached models on a definitive 401 failure', () => {
    const catalogMemory = new ModelCatalogMemory();
    catalogMemory.resolve('openai', [
      { ...CACHED_FREEBUFF_MODEL, id: 'gpt-5', apiModelId: 'gpt-5', provider: 'openai' },
    ]);

    const host: ProviderStatusHost = {
      providers: new Map(),
      providerConfigs: new Map<ProviderName, ProviderConfig>([
        ['openai', { name: 'openai', baseUrl: '', disabled: false, apiKey: 'sk-bad' }],
      ]),
      verificationRecords: new Map([
        [
          'openai',
          {
            state: 'failed',
            checkedAt: Date.now(),
            scope: 'credential',
            error: 'HTTP 401 Unauthorized',
          },
        ],
      ]),
      customProviderIds: new Set(),
      acpAgentIds: new Set(),
      autoDetectedSources: new Map(),
      catalogMemory,
      visibleProviderNames: () => ['openai'],
      authModeFor: () => 'api_key',
      isCircuitOpen: () => false,
      hasBedrockEnvironment: () => false,
    };

    const [entry] = assembleProviderStatus(host);
    expect(entry.models).toEqual([]);
    expect(entry.allAvailableModels).toEqual([]);
  });
});
