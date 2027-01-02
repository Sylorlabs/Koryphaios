import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderInfo } from '@koryphaios/shared';
import { getModelConfigurationWarning, isEnabledModelSelection } from '$lib/utils/model-config';
import { buildModelPickerOptions } from '$lib/utils/model-picker-options';
import { providersStore } from './providers.svelte';

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock('$lib/api.svelte', () => ({
  apiFetch,
  parseJsonResponse: (response: Response) => response.json(),
}));
vi.mock('@tauri-apps/plugin-shell', () => ({ open: vi.fn() }));

function catalog(models: string[]): ProviderInfo {
  return {
    name: 'devin',
    enabled: true,
    authenticated: true,
    models,
    modelCatalogAuthoritative: true,
    allAvailableModels: models.map((id) => ({ id, name: id })),
  } as ProviderInfo;
}

const old = catalog(['opus', 'swe-2-flash']);
const current = catalog(['swe-2-flash', 'swe-1.6-slow']);

afterEach(() => {
  providersStore.setProviderStatusList([]);
  apiFetch.mockReset();
});

describe('provider status ordering', () => {
  it.each(['push', 'refresh'])(
    'keeps a downgrade from a %s ahead of an older GET',
    async (source) => {
      providersStore.setProviderStatusList([old]);
      let finish!: (value: Response) => void;
      apiFetch.mockReturnValueOnce(new Promise<Response>((resolve) => (finish = resolve)));
      apiFetch.mockImplementation(() => Promise.resolve(Response.json({ ok: true, data: [] })));
      const loading = providersStore.loadProvidersFromApi();
      if (source === 'push') providersStore.setProviderStatusList([current]);
      else {
        apiFetch.mockResolvedValueOnce(Response.json({ ok: true, status: current }));
        await providersStore.refreshProvider('devin', { silent: true });
      }
      finish(Response.json({ ok: true, data: [old] }));
      await loading;
      expect(buildModelPickerOptions(providersStore.statusList).map((m) => m.model)).toEqual(
        current.models,
      );
    },
  );

  it('keeps a newer GET ahead of an old per-provider refresh', async () => {
    providersStore.setProviderStatusList([old]);
    let finish!: (value: Response) => void;
    apiFetch.mockReturnValueOnce(new Promise<Response>((resolve) => (finish = resolve)));
    const refreshing = providersStore.refreshProvider('devin', { silent: true });
    apiFetch.mockResolvedValueOnce(Response.json({ ok: true, data: [current] }));
    await providersStore.loadProvidersFromApi();
    finish(Response.json({ ok: true, status: old }));
    expect((await refreshing).status?.models).toEqual(current.models);
    expect(providersStore.getProviderStatus('devin')?.models).toEqual(current.models);
  });

  it('does not resurrect a revoked catalog when a delayed refresh completes', async () => {
    providersStore.setProviderStatusList([old]);
    apiFetch.mockResolvedValueOnce(Response.json({ ok: true, status: old }));
    const refreshing = providersStore.refreshProvider('devin', { silent: true });
    providersStore.setProviderStatusList([catalog([])]);
    expect((await refreshing).status?.models).toEqual([]);
    expect(buildModelPickerOptions(providersStore.statusList)).toEqual([]);
  });
});

describe('model preference recovery', () => {
  const stale = {
    ...current,
    models: [],
    selectedModels: ['opus'],
    modelCatalogAuthoritative: false,
  };

  it('blocks replacements for an all-stale filter, including non-authoritative projections', () => {
    expect(buildModelPickerOptions([stale])).toEqual([]);
    expect(isEnabledModelSelection([stale], 'devin:swe-2-flash')).toBe(false);
    expect(getModelConfigurationWarning([stale], 'devin:opus')).toContain('Manage Models');
    expect(buildModelPickerOptions([{ ...stale, selectedModels: [] }])).toHaveLength(2);
  });

  it.each([
    { selected: ['swe-2-flash'], expected: ['swe-2-flash'] },
    { selected: [], expected: current.models },
  ])(
    'applies the saved selection $selected even if the subsequent GET fails',
    async ({ selected, expected }) => {
      providersStore.setProviderStatusList([stale]);
      apiFetch.mockResolvedValueOnce(Response.json({ ok: true }));
      apiFetch.mockResolvedValueOnce(Response.json({ ok: false }));
      expect(await providersStore.saveSelectedModels('devin', selected, false)).toBe(true);
      expect(providersStore.getProviderStatus('devin')?.selectedModels).toEqual(selected);
      expect(buildModelPickerOptions(providersStore.statusList).map((m) => m.model)).toEqual(
        expected,
      );
    },
  );
});
