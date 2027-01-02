import { describe, expect, it } from 'vitest';
import {
  isAccountScopedModelId,
  isFreebuffCatalogModelId,
  resolveModelDisplayNameFromProviders,
  unresolvedModelLabel,
} from './unresolved-model-label';

describe('unresolvedModelLabel', () => {
  it('hides an account-scoped CLI model id behind a disconnected label', () => {
    const id = 'codex-account:Y2xpOmNvZGV4OkwxK0FCQw:gpt-5.5';
    expect(isAccountScopedModelId(id)).toBe(true);
    expect(unresolvedModelLabel('Codex', id)).toBe('Codex (disconnected)');
    expect(unresolvedModelLabel(null, id)).toBe('Disconnected');
  });

  it('hides opaque Freebuff catalog ids without exposing catalog text', () => {
    const id = 'freebuff/catalog-m-096e75164d';
    expect(isFreebuffCatalogModelId(id)).toBe(true);
    expect(unresolvedModelLabel('Freebuff', id)).toBe('Freebuff model');
    expect(unresolvedModelLabel(null, id)).toBe('Freebuff model');
  });

  it('keeps an ordinary unresolved model name', () => {
    expect(unresolvedModelLabel('OpenAI', 'gpt-4o')).toBe('gpt-4o');
  });
});

describe('resolveModelDisplayNameFromProviders', () => {
  const providers = [
    {
      name: 'freebuff',
      allAvailableModels: [
        {
          id: 'freebuff/catalog-m-096e75164d',
          apiModelId: 'freebuff/catalog-m-096e75164d',
          name: 'DeepSeek V4.1 Flash',
        },
      ],
    },
  ];

  it('resolves Freebuff catalog model ids to their display name from the catalog', () => {
    expect(
      resolveModelDisplayNameFromProviders(providers, 'freebuff/catalog-m-096e75164d', {
        provider: 'freebuff',
      }),
    ).toBe('DeepSeek V4.1 Flash');
    expect(
      resolveModelDisplayNameFromProviders(
        providers,
        'freebuff-account:L3RtcC9wcm9maWxl:freebuff/catalog-m-096e75164d',
        { provider: 'freebuff' },
      ),
    ).toBe('DeepSeek V4.1 Flash');
  });

  it('uses an explicit backend displayName when present and never leaks catalog ids', () => {
    expect(
      resolveModelDisplayNameFromProviders([], 'freebuff/catalog-m-retired', {
        provider: 'freebuff',
        displayName: 'Solar Pro 4',
      }),
    ).toBe('Solar Pro 4');
    expect(
      resolveModelDisplayNameFromProviders([], 'freebuff/catalog-m-retired', {
        provider: 'freebuff',
      }),
    ).toBe('Freebuff model');
    expect(
      resolveModelDisplayNameFromProviders([], 'freebuff/catalog-deepseek-v4-flash', {
        provider: 'freebuff',
      }),
    ).toBe('deepseek-v4-flash');
  });
});
