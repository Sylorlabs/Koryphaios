import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ModelSelection } from './model-selection.svelte';
import type { Freebuff } from './freebuff.svelte';
import type { FusionState } from './fusion.svelte';
import ComposerModelControl from './ComposerModelControl.svelte';
import type { ModelPickerOption } from '$lib/utils/model-picker-options';

const fixtures = vi.hoisted(() => {
  const providers = [
    {
      name: 'devin',
      enabled: true,
      activeAccountId: 'remaining',
      accounts: [{ id: 'remaining', label: 'Remaining account' }],
    },
  ];
  return {
    providers,
    inspectModelCatalog: vi.fn(),
    refreshProvider: vi.fn(),
    refreshingProviders: {} as Record<string, boolean>,
  };
});
vi.mock('$lib/stores/websocket.svelte', () => ({
  wsStore: {
    get providers() {
      return fixtures.providers;
    },
  },
}));
vi.mock('$lib/stores/providers.svelte', () => ({
  providersStore: {
    inspectModelCatalog: fixtures.inspectModelCatalog,
    refreshProvider: fixtures.refreshProvider,
    refreshingProviders: fixtures.refreshingProviders,
    getProviderStatus: (name: string) =>
      fixtures.providers.find((provider) => provider.name === name),
  },
}));
beforeEach(() => {
  fixtures.providers.splice(0, fixtures.providers.length, {
    name: 'devin',
    enabled: true,
    activeAccountId: 'remaining',
    accounts: [{ id: 'remaining', label: 'Remaining account' }],
  });
  fixtures.inspectModelCatalog.mockClear();
  fixtures.refreshProvider.mockClear();
  for (const key of Object.keys(fixtures.refreshingProviders))
    delete fixtures.refreshingProviders[key];
});
afterEach(() => {
  cleanup();
  localStorage.clear();
});
vi.mock('$lib/components/icons/ProviderIcon.svelte', async () => ({
  default: (await import('lucide-svelte/icons/circle')).default,
}));

it.each([true, false])(
  'allows explicitly replacing a removed account with models available = %s',
  async (hasModels) => {
    const onSelectAccount = vi.fn();
    const options = hasModels
      ? [{ value: 'devin:flash', model: 'flash', name: 'Flash', label: 'Flash', provider: 'devin' }]
      : [];
    render(ComposerModelControl, {
      props: {
        modelSel: { pickerOpen: true, expandedProvider: 'devin' } as ModelSelection,
        selectedAccounts: { devin: 'removed' },
        onSelectAccount,
        currentProvider: 'devin',
        selectedModel: 'devin:opus',
        selectedModelLabel: 'Opus',
        selectedModelShortLabel: 'Opus',
        options,
        catalogSize: options.length,
        providerLabel: () => 'Devin',
        freebuff: {} as Freebuff,
        fusion: {} as FusionState,
      },
    });
    const account = screen.getByRole('radio', { name: 'Remaining account' });
    expect(account.getAttribute('aria-checked')).toBe('false');
    await fireEvent.click(account);
    expect(onSelectAccount).toHaveBeenCalledWith('devin', 'remaining');
  },
);

function option(provider: string, model: string, prices?: [number, number]): ModelPickerOption {
  return {
    provider,
    model,
    value: provider + ':' + model,
    name: model,
    label: model,
    ...(prices ? { costPerMInputTokens: prices[0], costPerMOutputTokens: prices[1] } : {}),
  };
}

function picker(
  options: ModelPickerOption[],
  selectedAccounts: Record<string, string> = {},
  visionOnly = false,
) {
  const onSelectAccount = vi.fn();
  const select = vi.fn();
  const modelSel = {
    pickerOpen: true,
    expandedProvider: 'devin',
    visionOnly,
    select,
  } as unknown as ModelSelection;
  const result = render(ComposerModelControl, {
    props: {
      modelSel,
      selectedAccounts,
      onSelectAccount,
      currentProvider: 'devin',
      selectedModel: 'devin:opus',
      selectedModelLabel: 'Opus',
      selectedModelShortLabel: 'Opus',
      options,
      catalogSize: options.length,
      providerLabel: (p: string) =>
        (
          ({ devin: 'Devin', unorouter: 'UnoRouter', cursor: 'Cursor', qoder: 'Qoder' }) as Record<
            string,
            string
          >
        )[p] ?? p,
      freebuff: {} as Freebuff,
      fusion: {} as FusionState,
    },
  });
  return { ...result, onSelectAccount, select };
}
function addProvider(name: string, enabled = true, activeAccountId = 'same') {
  fixtures.providers.push({
    name,
    enabled,
    activeAccountId,
    accounts: [{ id: activeAccountId, label: name + ' account' }],
  });
}

it('anchors search first and scopes refresh and account chips to the expanded provider, including empty catalogs', async () => {
  addProvider('cursor');
  addProvider('qoder', false);
  const { onSelectAccount, select } = picker([option('devin', 'Flash')]);
  const search = screen.getByRole('searchbox', { name: 'Search quick models' });
  const devin = screen.getByRole('listitem', { name: 'Devin' });
  const cursor = screen.getByRole('listitem', { name: 'Cursor' });
  const refresh = within(devin).getByRole('button', { name: 'Refresh Devin models' });
  expect(search.compareDocumentPosition(refresh) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(within(cursor).queryByRole('button', { name: 'Refresh Cursor models' })).toBeNull();
  expect(screen.queryByRole('listitem', { name: 'Qoder' })).toBeNull();
  await fireEvent.click(within(cursor).getByRole('button', { name: 'Cursor (0)' }));
  expect(fixtures.inspectModelCatalog).toHaveBeenCalledWith('cursor');
  const cursorRefresh = within(cursor).getByRole('button', { name: 'Refresh Cursor models' });
  expect(
    within(cursor).getByRole('radio', { name: 'cursor account' }).getAttribute('aria-checked'),
  ).toBe('true');
  await fireEvent.click(cursorRefresh);
  expect(fixtures.refreshProvider).toHaveBeenCalledExactlyOnceWith('cursor');
  expect(onSelectAccount).not.toHaveBeenCalled();
  expect(select).not.toHaveBeenCalled();
  await fireEvent.input(search, { target: { value: 'cursor' } });
  expect(screen.getByRole('listitem', { name: 'Cursor' })).toBeTruthy();
  expect(screen.queryByRole('listitem', { name: 'Devin' })).toBeNull();
  await fireEvent.input(search, { target: { value: '' } });
  expect(screen.getByRole('listitem', { name: 'Devin' })).toBeTruthy();
});

it('disables refresh instead of switching the active catalog account when the chat is pinned elsewhere', async () => {
  fixtures.providers[0].accounts.push({ id: 'pinned', label: 'Chat account' });
  const { onSelectAccount, select } = picker([], { devin: 'pinned' });
  const row = screen.getByRole('listitem', { name: 'Devin' });
  const refresh = within(row).getByRole('button', {
    name: 'Refresh Devin models',
  }) as HTMLButtonElement;
  expect(refresh.disabled).toBe(true);
  expect(
    within(row).getByRole('radio', { name: 'Chat account' }).getAttribute('aria-checked'),
  ).toBe('true');
  expect(
    within(row).getByRole('radio', { name: 'Remaining account' }).getAttribute('aria-checked'),
  ).toBe('false');
  await fireEvent.click(refresh);
  expect(fixtures.refreshProvider).not.toHaveBeenCalled();
  expect(fixtures.inspectModelCatalog).not.toHaveBeenCalled();
  expect(onSelectAccount).not.toHaveBeenCalled();
  expect(select).not.toHaveBeenCalled();
});

it('offers a local UnoRouter free filter only with explicit free markers or zero pricing, never affecting other providers', async () => {
  addProvider('unorouter');
  picker([
    option('devin', 'Regular'),
    option('unorouter', 'light:free'),
    option('unorouter', 'zero', [0, 0]),
    option('unorouter', 'paid', [1, 2]),
    option('unorouter', 'unknown'),
    option('unorouter', 'contradictory:free', [1, 0]),
  ]);
  const row = screen.getByRole('listitem', { name: 'UnoRouter' });
  expect(screen.queryByRole('checkbox', { name: 'Free tier only' })).toBeNull();
  await fireEvent.click(within(row).getByRole('button', { name: 'UnoRouter (5)' }));
  const filter = within(row).getByRole('checkbox', { name: 'Free tier only' });
  await fireEvent.click(filter);
  expect(within(row).getByRole('listitem', { name: 'light:free' })).toBeTruthy();
  expect(within(row).getByRole('listitem', { name: 'zero' })).toBeTruthy();
  expect(within(row).queryByRole('listitem', { name: 'paid' })).toBeNull();
  expect(within(row).queryByRole('listitem', { name: 'unknown' })).toBeNull();
  expect(within(row).queryByRole('listitem', { name: 'contradictory:free' })).toBeNull();
  expect(screen.getByRole('listitem', { name: 'Regular' })).toBeTruthy();
  expect(fixtures.refreshProvider).not.toHaveBeenCalled();
  await fireEvent.click(filter);
  expect(within(row).getByRole('listitem', { name: 'paid' })).toBeTruthy();
});

it('does not offer an unverified free filter or empty provider rows in vision-only mode', async () => {
  addProvider('unorouter');
  picker([option('devin', 'Vision')], {}, true);
  expect(screen.queryByRole('listitem', { name: 'UnoRouter' })).toBeNull();
  expect(screen.queryByRole('checkbox', { name: 'Free tier only' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Refresh Devin models' })).toBeNull();
});
