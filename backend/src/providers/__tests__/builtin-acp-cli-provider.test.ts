import { describe, expect, it } from 'bun:test';
import {
  BUILTIN_ACP_CLI_BY_PROVIDER,
  BUILTIN_ACP_CLI_PROVIDER_NAMES,
  BUILTIN_ACP_CLI_SPECS,
  BuiltinAcpCliProvider,
  isBuiltinAcpCliProvider,
} from '../acp/builtin-cli-provider';
import { ACP_DEFAULT_MODEL_ID } from '../acp/provider';
import { createProviderInstance } from '../provider-factory';

import { PROVIDER_MANIFEST, providerSupport } from '@koryphaios/shared';
import { getProviderDisplay } from '../provider-display';

describe('BuiltinAcpCliProvider', () => {
  it('registers all 24 promoted ACP CLI providers with unique binaries, registry ids, and display metadata', () => {
    expect(BUILTIN_ACP_CLI_PROVIDER_NAMES).toEqual([
      'kiro',
      'junie',
      'factory',
      'goose',
      'cortexcode',
      'amp',
      'auggie',
      'autohand',
      'corust',
      'crow-cli',
      'deepagents',
      'dimcode',
      'dirac',
      'fast-agent',
      'harn',
      'kimchi',
      'minion-code',
      'muse-code',
      'nova',
      'pi-acp',
      'poolside',
      'sigit',
      'stakpak',
      'vtcode',
    ]);
    const registryIds = new Set(BUILTIN_ACP_CLI_SPECS.map((s) => s.registryId));
    expect(registryIds.size).toBe(BUILTIN_ACP_CLI_SPECS.length);

    for (const spec of BUILTIN_ACP_CLI_SPECS) {
      expect(isBuiltinAcpCliProvider(spec.provider)).toBe(true);
      expect(BUILTIN_ACP_CLI_BY_PROVIDER.get(spec.provider)).toBe(spec);
      const display = getProviderDisplay(spec.provider);
      expect(display?.label).toBe(spec.label);
      expect(display?.iconPath).toBe(`/provider-icons/${spec.provider}-color.svg`);
      expect(display?.credentialUrl).toBeTruthy();
      const instance = createProviderInstance(
        spec.provider,
        {
          name: spec.provider,
          baseUrl: '',
          disabled: false,
        },
        new Set(),
      );
      expect(instance).toBeInstanceOf(BuiltinAcpCliProvider);
      expect(instance?.name).toBe(spec.provider);
    }
  });

  it('requires credential links for API-key setup providers, not the retired GitHub Models identity', () => {
    const retained = PROVIDER_MANIFEST.find((entry) => entry.name === 'github-models');
    expect(retained).toMatchObject({ authMode: 'api_key', envKeys: [] });
    expect(providerSupport('github-models')).toMatchObject({
      tier: 'unavailable',
      capabilities: [],
    });
    expect(getProviderDisplay('github-models')?.credentialUrl).toBeUndefined();

    const missing = PROVIDER_MANIFEST.filter(
      (entry) =>
        entry.name !== 'github-models' &&
        (entry.authMode === 'api_key' || entry.authMode === 'api_key_or_auth') &&
        !getProviderDisplay(entry.name as Parameters<typeof getProviderDisplay>[0])?.credentialUrl,
    ).map((entry) => entry.name);
    expect(missing).toEqual([]);
  });

  it('falls back to npx/uvx runner only when configured, never on autoDetected availability', () => {
    const deepagentsSpec = BUILTIN_ACP_CLI_BY_PROVIDER.get('deepagents')!;
    const spec = {
      ...deepagentsSpec,
      binary: 'definitely-not-installed-kory-acp-binary',
      runner: { tool: 'npx' as const, package: 'deepagents-acp' },
    };
    const autoDetected = new BuiltinAcpCliProvider(
      { name: spec.provider, baseUrl: '', disabled: false, autoDetected: true },
      spec,
    );
    // Must not falsely claim installed via auto-detect just because npx exists.
    expect(autoDetected.isAvailable()).toBe(false);
  });

  it('negative-caches a missing binary and returns a clear verification error', async () => {
    const spec = {
      ...BUILTIN_ACP_CLI_SPECS[0]!,
      binary: 'definitely-not-installed-kory-acp-binary',
    };
    const provider = new BuiltinAcpCliProvider(
      { name: spec.provider, baseUrl: '', disabled: false },
      spec,
    );

    expect(provider.isAvailable()).toBe(false);
    expect(provider.listModels()).toEqual([]);

    const discovered = await provider.discoverModels(true);
    expect(discovered).toEqual([]);
    expect(provider.isModelCatalogAuthoritative()).toBe(false);
    expect(provider.getModelDiscoveryError()).toContain('was not found on PATH');

    const verdict = await provider.verifyConnection();
    expect(verdict.ok).toBe(false);
    expect(verdict.error).toContain('was not found on PATH');
  });

  it('returns disabled availability and emits a clear error when streaming without a binary', async () => {
    const spec = {
      ...BUILTIN_ACP_CLI_SPECS[1]!,
      binary: 'definitely-not-installed-kory-acp-binary',
    };
    const provider = new BuiltinAcpCliProvider(
      { name: spec.provider, baseUrl: '', disabled: true },
      spec,
    );
    expect(provider.isAvailable()).toBe(false);

    const events = [];
    for await (const event of provider.streamResponse({
      model: ACP_DEFAULT_MODEL_ID,
      messages: [{ role: 'user', content: 'hello' }],
    })) {
      events.push(event);
    }
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('error');
  });
});
