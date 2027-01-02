import { cleanup, render, screen } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import ProviderCardExpanded from './ProviderCardExpanded.svelte';

vi.mock('$lib/stores/providers.svelte', () => ({
  cliLoginProviders: new Set(), loadProvidersFromApi: vi.fn(),
  providersStore: {
    getProviderCaps: () => ({}), getProviderAccounts: () => [{ id:'old', source:'saved' }],
    accountsLoading: {}, cliLoginSessions: {}, supportsCliLoginByProvider: {},
    usesBrowserAuth: () => false, getOrderedFallbackAccounts: () => [],
    getCustomProviderIcon: () => undefined, disconnectProvider: vi.fn(),
  },
}));

afterEach(cleanup);
it('blocked retired provider with a retained credential displays removal, not connection or model controls', () => {
  render(ProviderCardExpanded, {
    prov: { key:'github-models', name:'GitHub Models' } as never,
    status: { enabled:true, credentialDetected:true, authenticated:false, adapterAvailable:false,
      configurationBlocked:true, connectionState:'unavailable', error:'GitHub Models was retired',
      models:[], allAvailableModels:[], selectedModels:['old-model'],
    } as never,
    badge:null,
  });
  expect(screen.getByText('GitHub Models was retired')).toBeTruthy();
  expect(screen.getByRole('button',{name:'Remove saved credentials'})).toBeTruthy();
  expect(screen.queryByRole('button',{name:/run safe check|manage models|rotate key|connect|add account/i})).toBeNull();
});
