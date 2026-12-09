// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderInfo } from '@koryphaios/shared';

vi.mock('./icons/ProviderIcon.svelte', async () => ({
  default: (await import('lucide-svelte/icons/circle')).default,
}));

import ModelPickerMenu from './ModelPickerMenu.svelte';
import { buildModelPickerOptions, providerDisplayLabel } from '$lib/utils/model-picker-options';

afterEach(() => cleanup());

const providers = [
  {
    name: 'openrouter',
    enabled: true,
    authenticated: true,
    models: [],
    allAvailableModels: [
      {
        id: 'priced',
        name: 'Priced',
        costPerMInputTokens: 0.15,
        costPerMOutputTokens: 0.6,
        costPerMInputCached: 0.075,
      },
      { id: 'unpriced', name: 'Unpriced' },
    ],
  },
  {
    name: 'freebuff',
    enabled: true,
    authenticated: true,
    models: [],
    allAvailableModels: [{ id: 'freebuff/catalog-a', name: 'Freebuff A', freebuckCost: 2 }],
  },
] as unknown as ProviderInfo[];

describe('model picker prices (shared by the composer and the fallback-chain editor)', () => {
  it('carries catalog prices through the shared option builder', () => {
    const [priced, unpriced] = buildModelPickerOptions(providers);
    expect(priced).toMatchObject({
      costPerMInputTokens: 0.15,
      costPerMOutputTokens: 0.6,
      costPerMInputCached: 0.075,
    });
    expect(unpriced.costPerMInputTokens).toBeUndefined();
  });

  it('shows the price per 1M tokens, "price unknown" honestly, and leaves freebuff to its account rate', () => {
    render(ModelPickerMenu, {
      options: buildModelPickerOptions(providers),
      onSelect: vi.fn(),
      initialExpandedProvider: 'openrouter',
    });
    const prices = screen.getAllByTestId('model-picker-price');
    expect(prices.map((node) => node.textContent?.trim())).toEqual([
      '$0.15 / $0.6 per 1M',
      'price unknown',
    ]);
    expect(prices[0].getAttribute('title')).toContain('$0.075 cached input');
  });

  it('can hide prices', () => {
    render(ModelPickerMenu, {
      options: buildModelPickerOptions(providers),
      onSelect: vi.fn(),
      initialExpandedProvider: 'openrouter',
      showPrices: false,
    });
    expect(screen.queryAllByTestId('model-picker-price')).toHaveLength(0);
  });

  it('names acp agents instead of capitalising the provider id', () => {
    expect(providerDisplayLabel('acp:my-agent')).toBe('my-agent (agent)');
  });
});
