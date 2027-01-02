import { describe, expect, it } from 'vitest';
import type { ProviderInfo } from '@koryphaios/shared';
import { buildModelPickerOptions } from './model-picker-options';
import { getModelConfigurationWarning } from './model-config';

function makeFreebuffProvider(overrides: Partial<ProviderInfo> = {}): ProviderInfo {
  return {
    name: 'freebuff',
    enabled: true,
    authenticated: false,
    adapterAvailable: false,
    connectionState: 'detected',
    offlineReason:
      'Freebuff is offline — Docker isn’t running. Start Docker or Colima to use Freebuff.',
    models: ['freebuff/catalog-m-demo'],
    allAvailableModels: [
      {
        id: 'freebuff/cli-default',
        apiModelId: 'freebuff/cli-default',
        name: 'Freebuff CLI default',
        provider: 'freebuff',
        contextWindow: 200_000,
        maxOutputTokens: 16_384,
        costPerMInputTokens: 0,
        costPerMOutputTokens: 0,
        canReason: false,
        supportsAttachments: false,
        tier: 'flagship',
      },
      {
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
      },
    ],
    selectedModels: [],
    hideModelSelector: false,
    authMode: 'cli_session',
    supportsApiKey: false,
    supportsAuthToken: false,
    requiresBaseUrl: false,
    ...overrides,
  };
}

describe('Freebuff cached offline picker visibility', () => {
  it('keeps cached Freebuff models in the picker when Freebuff is offline with an offlineReason', () => {
    const options = buildModelPickerOptions([makeFreebuffProvider()]);
    expect(options.map((o) => o.value)).toEqual(['freebuff:freebuff/catalog-m-demo']);
  });

  it('still hides providers that are disabled or lack an offlineReason when unavailable', () => {
    expect(buildModelPickerOptions([makeFreebuffProvider({ enabled: false })])).toEqual([]);
    expect(buildModelPickerOptions([makeFreebuffProvider({ offlineReason: undefined })])).toEqual(
      [],
    );
  });

  it('shows the plain-language offlineReason instead of "no longer available" when selected', () => {
    const providers = [
      makeFreebuffProvider(),
      makeFreebuffProvider({
        name: 'openai',
        authenticated: true,
        adapterAvailable: true,
        connectionState: 'verified',
        offlineReason: undefined,
        models: ['gpt-5'],
        allAvailableModels: [],
      }),
    ];
    expect(getModelConfigurationWarning(providers, 'freebuff:freebuff/catalog-m-demo')).toBe(
      'Freebuff is offline — Docker isn’t running. Start Docker or Colima to use Freebuff.',
    );
  });
});

describe('Codex catalog availability', () => {
  const codex = makeFreebuffProvider({
    name: 'codex',
    authenticated: true,
    adapterAvailable: true,
    connectionState: 'verified',
    offlineReason: undefined,
    modelCatalogAuthoritative: true,
    models: ['current-model'],
    allAvailableModels: [
      {
        ...makeFreebuffProvider().allAvailableModels[0],
        id: 'current-model',
        name: 'Current Model',
        provider: 'codex',
      },
    ],
  });

  it('keeps the explicit model from falling back to a catalog neighbor', () => {
    expect(getModelConfigurationWarning([codex], 'codex:replaced-model')).toContain(
      'replaced-model',
    );
    expect(buildModelPickerOptions([codex]).map(({ value }) => value)).toEqual([
      'codex:current-model',
    ]);
  });

  it('requires verification and honors an authoritative empty catalog', () => {
    expect(buildModelPickerOptions([{ ...codex, connectionState: 'detected' }])).toEqual([]);
    expect(buildModelPickerOptions([{ ...codex, models: [] }])).toEqual([]);
    expect(
      buildModelPickerOptions([
        {
          ...codex,
          activeAccountId: 'expired',
          accounts: [
            {
              id: 'expired',
              label: 'Expired',
              provider: 'codex',
              source: 'saved',
              health: 'expired',
            },
          ],
        },
      ]),
    ).toEqual([]);
  });
});
