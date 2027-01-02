import { describe, expect, test } from 'bun:test';
import type { ModelDef, ProviderName } from '@koryphaios/shared';
import { checkFallbackSteps } from './fallback-chain-check';
import {
  buildFallbackLookup,
  pickerVisibleModelIds,
  type FallbackRegistryLike,
  type PickerVisibleStatusEntry,
} from './fallback-chain-lookup';
import type { Provider } from '../providers/types';
import type { ProviderStatusEntry } from '../providers/provider-registry-types';

/** A minimal catalog row for status fixtures. */
function modelDef(id: string): ModelDef {
  return { id, name: id } as ModelDef;
}

/** A status row carrying only the fields the fallback lookup reads. */
function statusEntry(
  name: string,
  overrides: Partial<PickerVisibleStatusEntry> = {},
): ProviderStatusEntry {
  return {
    name: name as ProviderName,
    enabled: true,
    authenticated: true,
    adapterAvailable: true,
    credentialDetected: true,
    connectionState: 'verified',
    models: [],
    allAvailableModels: [],
    selectedModels: [],
    hideModelSelector: false,
    contextWindowOptions: [],
    authMode: 'api_key',
    supportsApiKey: true,
    supportsAuthToken: false,
    requiresBaseUrl: false,
    circuitOpen: false,
    ...overrides,
  };
}

/** A registry fake whose raw adapter list can differ from its status rows. */
function fakeRegistry(options: {
  rawModels?: Record<string, string[]>;
  selectedModels?: string[];
  status?: ProviderStatusEntry[];
  statusError?: boolean;
  statusCalls?: { count: number };
}): FallbackRegistryLike {
  const rawNames = new Set([
    ...Object.keys(options.rawModels ?? {}),
    ...(options.status ?? []).map((entry) => entry.name),
  ]);
  return {
    get: (name) => {
      if (!rawNames.has(name)) return undefined;
      const ids = options.rawModels?.[name] ?? [];
      return {
        name,
        config: { selectedModels: options.selectedModels },
        isAvailable: () => true,
        listModels: () => ids.map(modelDef),
      } as unknown as Provider;
    },
    getStatus: () => {
      if (options.statusCalls) options.statusCalls.count += 1;
      if (options.statusError) throw new Error('status assembly failed');
      return options.status ?? [];
    },
  };
}

describe('pickerVisibleModelIds', () => {
  test('a disabled or unavailable provider offers no models', () => {
    const base = { models: ['m1'], allAvailableModels: [modelDef('m1')] };
    expect(pickerVisibleModelIds({ ...base, enabled: false, adapterAvailable: true })).toEqual([]);
    expect(pickerVisibleModelIds({ ...base, enabled: true, adapterAvailable: false })).toEqual([]);
  });

  test('a rich catalog is intersected with the enabled ids', () => {
    expect(
      pickerVisibleModelIds({
        enabled: true,
        adapterAvailable: true,
        models: ['m2'],
        allAvailableModels: [modelDef('m1'), modelDef('m2')],
      }),
    ).toEqual(['m2']);
  });

  test('an all-stale preference cannot expand a fallback chain', () => {
    expect(pickerVisibleModelIds({
      enabled: true,
      adapterAvailable: true,
      models: [],
      selectedModels: ['retired'],
      allAvailableModels: [modelDef('m1')],
    })).toEqual([]);
  });

  test('a legacy row without a configured selection exposes the whole catalog', () => {
    expect(
      pickerVisibleModelIds({
        enabled: true,
        adapterAvailable: true,
        models: [],
        allAvailableModels: [modelDef('m1'), modelDef('m2')],
      }),
    ).toEqual(['m1', 'm2']);
  });

  test('a bare provider offers its enabled ids directly', () => {
    expect(
      pickerVisibleModelIds({
        enabled: true,
        adapterAvailable: true,
        models: ['m1'],
        allAvailableModels: [],
      }),
    ).toEqual(['m1']);
  });
});

describe('buildFallbackLookup picker alignment', () => {
  test('a model the picker offered from status passes even when the raw list lacks it', () => {
    const registry = fakeRegistry({
      rawModels: { unorouter: ['other-model'] },
      status: [
        statusEntry('unorouter', {
          models: ['gemini-4-neon:free', 'other-model'],
          allAvailableModels: [modelDef('gemini-4-neon:free'), modelDef('other-model')],
        }),
      ],
    });
    const lookup = buildFallbackLookup(registry);
    expect(
      checkFallbackSteps([{ provider: 'unorouter', model: 'gemini-4-neon:free' }], lookup),
    ).toEqual({ ok: true, statuses: ['ready'] });
  });

  test('a model the picker hides through enabled filtering is unavailable', () => {
    const registry = fakeRegistry({
      rawModels: { openai: ['gpt-5', 'gpt-4.1'] },
      status: [
        statusEntry('openai', {
          models: ['gpt-5'],
          allAvailableModels: [modelDef('gpt-5'), modelDef('gpt-4.1')],
        }),
      ],
    });
    const lookup = buildFallbackLookup(registry);
    const result = checkFallbackSteps([{ provider: 'openai', model: 'gpt-4.1' }], lookup);
    expect(result).toMatchObject({ ok: false, stepIndex: 0 });
    if (!result.ok) expect(result.error).toContain('not a chat model offered by openai');
  });

  test('an unavailable provider stays a non-blocking provider_disconnected step', () => {
    const registry = fakeRegistry({
      rawModels: { openai: ['gpt-5'] },
      status: [statusEntry('openai', { adapterAvailable: false })],
    });
    const lookup = buildFallbackLookup(registry);
    expect(checkFallbackSteps([{ provider: 'openai', model: 'gpt-5' }], lookup)).toEqual({
      ok: true,
      statuses: ['provider_disconnected'],
    });
  });

  test('the status snapshot is assembled once for every step', () => {
    const statusCalls = { count: 0 };
    const registry = fakeRegistry({
      statusCalls,
      status: [
        statusEntry('openai', { models: ['gpt-5'], allAvailableModels: [modelDef('gpt-5')] }),
        statusEntry('anthropic', {
          models: ['sonnet'],
          allAvailableModels: [modelDef('sonnet')],
        }),
      ],
    });
    const lookup = buildFallbackLookup(registry);
    checkFallbackSteps(
      [
        { provider: 'openai', model: 'gpt-5' },
        { provider: 'anthropic', model: 'sonnet' },
      ],
      lookup,
    );
    expect(statusCalls.count).toBe(1);
  });

  test('a status assembly failure still respects the adapter preference', () => {
    const registry = fakeRegistry({
      rawModels: { openai: ['gpt-5'] },
      selectedModels: ['retired'],
      statusError: true,
    });
    expect(buildFallbackLookup(registry).listModelIds('openai')).toEqual([]);
  });

  test('a status assembly failure falls back to the raw adapter list', () => {
    const registry = fakeRegistry({
      rawModels: { openai: ['gpt-5'] },
      statusError: true,
    });
    const lookup = buildFallbackLookup(registry);
    expect(checkFallbackSteps([{ provider: 'openai', model: 'gpt-5' }], lookup)).toEqual({
      ok: true,
      statuses: ['ready'],
    });
  });

  test('a provider with no status row falls back to the raw adapter list', () => {
    const registry = fakeRegistry({
      rawModels: { openai: ['gpt-5'] },
      status: [],
    });
    const lookup = buildFallbackLookup(registry);
    expect(lookup.listModelIds('openai')).toEqual(['gpt-5']);
    expect(lookup.isConnected('openai')).toBe(true);
  });
});
