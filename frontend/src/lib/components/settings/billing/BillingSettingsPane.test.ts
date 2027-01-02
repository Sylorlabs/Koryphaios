import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { afterEach, expect, test, vi } from 'vitest';
import { tick } from 'svelte';
import { normalizeBillingDisplay } from '@koryphaios/shared';
import { settingsShell } from '../settings-shell-state.svelte';
import { billingDisplay } from '$lib/stores/billing-display.svelte';
import BillingSettingsPane from './BillingSettingsPane.svelte';
import { billingPane } from './billing-pane-state.svelte';

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('$lib/api.svelte', () => ({
  apiFetch: mocks.apiFetch,
  parseJsonResponse: (response: Response) => response.json(),
}));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('$lib/utils/model-picker-options', () => ({
  formatModelDisplayName: (model: string) => model,
}));
vi.mock('$lib/stores/providers.svelte', () => ({
  providersStore: { statusList: [], getProviderDisplayLabel: (id: string) => id },
}));
vi.mock('$lib/stores/devices.svelte', () => ({ deviceStore: {} }));
vi.mock('../../icons/ProviderIcon.svelte', async () => ({
  default: (await import('lucide-svelte/icons/box')).default,
}));

afterEach(() => {
  cleanup();
  mocks.apiFetch.mockReset();
  localStorage.removeItem('koryphaios-billing-preferences-v1');
});

test("API-equivalent values are opt-in and explicit legacy preferences survive", () => {
  expect(normalizeBillingDisplay(undefined).showSubscriptionApiEquivalent).toBe(false);
  expect(normalizeBillingDisplay({excludedProviders:[],viewMode:"tokens"}).showSubscriptionApiEquivalent).toBe(false);
  expect(normalizeBillingDisplay({showSubscriptionApiEquivalent:true}).showSubscriptionApiEquivalent).toBe(true);
  expect(normalizeBillingDisplay({showSubscriptionApiEquivalent:false}).showSubscriptionApiEquivalent).toBe(false);
  expect(normalizeBillingDisplay({showSubscriptionApiEquivalent:"true"}).showSubscriptionApiEquivalent).toBe(false);
});

test('billing display settings sync to the pane, sidebar and API without echoing manager writes', async () => {
  billingDisplay.applyRemote({excludedProviders:[],showSubscriptionApiEquivalent:true,viewMode:'cost'});
  const writes: unknown[] = [];
  const changed = vi.fn();
  window.addEventListener('kory:billing-preferences-changed', changed);
  mocks.apiFetch.mockImplementation(async (path: string, init?: RequestInit) => {
    if (init?.method === 'PUT') {
      expect(path).toBe('/api/desktop-ui/billing');
      writes.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true, data: billingDisplay.current });
    }
    if (path.startsWith('/api/billing/provider-memory'))
      return Response.json({ ok: true, accounts: [] });
    if (path.startsWith('/api/usage'))
      return Response.json({
        ok: true,
        data: { entries: [], totals: { totalCount: 0, byKind: {} } },
      });
    return Response.json({ ok: true, availableBillingProviders: ['openrouter'] });
  });
  try {
    render(BillingSettingsPane, { active: true, open: true });
    expect(await screen.findByText('API equivalent')).toBeTruthy();
    await fireEvent.click(screen.getByText('Billing controls'));
    const provider = await screen.findByRole('switch', { name: 'openrouter' });
    expect(provider.getAttribute('aria-checked')).toBe('true');
    billingDisplay.applyRemote({
      excludedProviders: ['openrouter'],
      showSubscriptionApiEquivalent: false,
      viewMode: 'cost',
    });
    await tick();
    expect(screen.queryByText('API equivalent')).toBeNull();
    expect(screen.getByText('Actual recorded cost')).toBeTruthy();
    expect(provider.getAttribute('aria-checked')).toBe('false');
    expect(changed).toHaveBeenCalledOnce();
    expect(
      mocks.apiFetch.mock.calls.some(([url]) => url.includes('summary?excludeProvider=openrouter')),
    ).toBe(true);
    expect(writes).toEqual([]);
    billingDisplay.applyRemote({ ...billingDisplay.current, viewMode: 'limits' });
    await tick();
    await fireEvent.click(screen.getByRole('button', { name: 'Open safety limits' }));
    expect(settingsShell.activeTab).toBe('experimental');
    expect(writes).toEqual([]);
    expect(
      JSON.parse(localStorage.getItem('koryphaios-billing-preferences-v1') ?? '{}')
        .showSubscriptionApiEquivalent,
    ).toBe(false);
    await fireEvent.click(provider);
    await fireEvent.click(screen.getByRole('switch', { name: 'Show API-equivalent costs' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Tokens' }));
    await waitFor(() =>
      expect(writes).toEqual([
        { excludedProviders: [] },
        { showSubscriptionApiEquivalent: true },
        { viewMode: 'tokens' },
      ]),
    );
  } finally {
    window.removeEventListener('kory:billing-preferences-changed', changed);
  }
});

test('groups subscription accounts, scopes selection, respects reported coverage and keeps estimates independent', async () => {
  billingDisplay.applyRemote({
    excludedProviders: [],
    showSubscriptionApiEquivalent: true,
    viewMode: 'tokens',
  });
  const through = '2026-12-31';
  const day = (offset: number) =>
    new Date(Date.parse(through + 'T00:00:00Z') - offset * 86400000).toISOString().slice(0, 10);
  const local = Array.from({ length: 30 }, (_, i) => ({
    date: day(29 - i),
    tokens: i === 29 ? 123 : 0,
    observed: i === 29,
  }));
  const providerDaily = Array.from({ length: 90 }, (_, i) => ({
    date: day(89 - i),
    tokens: 9,
    observed: true,
  }));
  const reportA = {
    provider: 'codex',
    accountId: 'a',
    accountLabel: 'Alpha',
    accountEmail: 'alpha@example.test',
    available: true,
    attribution: 'account',
    usageSource: 'local-session-history',
    dailyUsage: local,
    historyCoverage: {
      source: 'local-records',
      from: day(29),
      through,
      observedDays: 1,
      supports90Days: false,
    },
    windows: [
      { period: 'day', tokensIn: 123, tokensOut: 0, hasObservedUsage: true },
      { period: 'hour', tokensIn: 0, tokensOut: 0, hasObservedUsage: false },
    ],
    quotas: [],
    byModel: Array.from({ length: 5 }, (_, i) => ({ model: 'synthetic-model-' + i, tokensIn: 20 + i, tokensOut: 3, apiEquivalent: 'synthetic-equivalent-' + i })),
    apiValueUsd: 12.34,
    apiValueCoverage: 'full',
  };
  const reportB = {
    provider: 'codex',
    accountId: 'b',
    accountLabel: 'Beta',
    accountEmail: 'beta@example.test',
    available: true,
    attribution: 'account',
    usageSource: 'codex-app-server',
    dailyUsage: providerDaily,
    historyCoverage: {
      source: 'provider-buckets',
      from: day(89),
      through,
      observedDays: 90,
      supports90Days: true,
    },
    windows: [],
    quotas: [],
    byModel: [],
    apiValueUsd: 98.76,
    apiValueCoverage: 'full',
  };
  const detected = [
    { provider: 'codex', id: 'a', label: 'Alpha', connectionState: 'connected' },
    { provider: 'codex', id: 'b', label: 'Beta', connectionState: 'connected' },
    { provider: 'codex', id: 'c', label: 'Gamma', connectionState: 'failed' },
  ];
  mocks.apiFetch.mockImplementation(async (path: string) => {
    if (path.startsWith('/api/billing/live'))
      return Response.json({
        ok: true,
        cliUsage: [reportA, reportB],
        sourceHealth: { cliUsage: { status: 'stale' } },
      });
    if (path.startsWith('/api/billing/summary'))
      return Response.json({ ok: true, detectedCliAccounts: detected });
    if (path.startsWith('/api/billing/provider-memory'))
      return Response.json({ ok: true, accounts: [] });
    if (path.startsWith('/api/usage'))
      return Response.json({
        ok: true,
        data: { entries: [], totals: { totalCount: 0, byKind: {} } },
      });
    return Response.json({ ok: true });
  });
  render(BillingSettingsPane, { active: true, open: true });
  const selector = await screen.findByRole('combobox', { name: 'codex subscription account' });
  expect(screen.getAllByRole('combobox', { name: 'codex subscription account' })).toHaveLength(1);
  expect(await screen.findByText('$12.3400')).toBeTruthy();
  expect(screen.queryByText('$98.7600')).toBeNull();
  expect(screen.getByText('Unreported')).toBeTruthy();
  const card = selector.closest('.billing-panel') as HTMLElement;
  const periods = within(card).getByRole("group",{name:"Recorded token usage by period"});
  expect(within(periods).getByText("Recorded tokens")).toBeTruthy();
  expect(within(periods).getByText("Unreported")).toBeTruthy();
  const trendValue = within(card).getByRole("group",{name:"Trend value"});
  expect(within(trendValue).getByText("Recorded range")).toBeTruthy();
  const plot = within(card).getByRole("img",{name:/Daily token usage from/});
  expect(plot.getAttribute("viewBox")).toBe("0 0 280 64");
  expect(plot.querySelectorAll("polyline")).toHaveLength(0); // one recorded day, no false bridge
  expect(plot.querySelectorAll("line")).toHaveLength(2); // baseline + isolated reported day
  const key = billingPane.subscriptionTrendKey(reportA);
  billingPane.activeSubscriptionTrendPoints[key] = 0;
  await tick();
  expect(within(trendValue).getByText("No record")).toBeTruthy();
  expect(within(card).getByRole("group",{name:"Trend value"})).toBe(trendValue);
  expect(within(card).getByRole("img",{name:/Daily token usage from/})).toBe(plot);
  billingPane.activeSubscriptionTrendPoints[key] = undefined;
  await tick();
  expect(within(trendValue).getByText("Recorded range")).toBeTruthy();
  await fireEvent.click(within(card).getByRole("button",{name:"Expand"}));
  expect(plot.getAttribute("viewBox")).toBe("0 0 280 128");
  await fireEvent.click(within(card).getByRole("button",{name:"Collapse"}));
  expect(plot.getAttribute("viewBox")).toBe("0 0 280 64");

  const fifth = within(card).getByText('synthetic-model-4').closest('details') as HTMLDetailsElement;
  expect(fifth).toBeTruthy();
  expect(fifth.open).toBe(false);
  await fireEvent.click(fifth.querySelector('summary')!);
  expect(fifth.open).toBe(true);
  expect(fifth.textContent).toContain('synthetic-equivalent-4');
  await fireEvent.click(fifth.querySelector('summary')!);
  expect(fifth.open).toBe(false);
  expect(screen.getByText(/Last reported usage/)).toBeTruthy();
  const ninety = screen.getByRole('button', { name: 'codex usage 90 days' }) as HTMLButtonElement;
  expect(ninety.disabled).toBe(true);
  await fireEvent.click(screen.getByRole('button', { name: 'codex usage 7 days' }));
  expect(screen.getByText('$12.3400')).toBeTruthy(); // fixed estimate, not remapped
  await fireEvent.click(selector);
  await fireEvent.click(screen.getByRole('option', { name: /Beta/ }));
  expect(await screen.findByText('$98.7600')).toBeTruthy();
  expect(screen.queryByText('$12.3400')).toBeNull();
  const available = screen.getByRole('button', {
    name: 'codex usage 90 days',
  }) as HTMLButtonElement;
  expect(available.disabled).toBe(false);
  await fireEvent.click(available);
  expect(available.getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByText(/All available means reported coverage, not lifetime/)).toBeTruthy();
  await fireEvent.click(screen.getByRole('combobox', { name: 'codex subscription account' }));
  await fireEvent.click(screen.getByRole('option', { name: /Gamma/ }));
  expect(await screen.findByText(/Usage unavailable for this account/)).toBeTruthy();
  expect(screen.queryByText('$98.7600')).toBeNull();
  expect(screen.queryByRole('button', { name: 'codex usage 90 days' })).toBeNull();
});


test('subscription trend keeps full endpoints inside the plot and does not bridge unreported days', () => {
  const days = [{date:'2026-12-01',tokens:10},{date:'2026-12-02',tokens:0},{date:'2026-12-03',tokens:0,observed:false},{date:'2026-12-04',tokens:5}];
  expect(billingPane.usageTrendSegments(days,64)).toEqual(['4.0,4.0 94.7,60.0','276.0,32.0']);
  expect(billingPane.usageTrendSegments(days,128)).toEqual(['4.0,4.0 94.7,124.0','276.0,64.0']);
  const event = (x: number) => ({clientX:x,currentTarget:{getBoundingClientRect:()=>({left:0,width:280})}}) as unknown as PointerEvent;
  billingPane.updateUsageTrendPoint(event(4),'synthetic-geometry',days);
  expect(billingPane.activeSubscriptionTrendPoints['synthetic-geometry']).toBe(0);
  billingPane.updateUsageTrendPoint(event(276),'synthetic-geometry',days);
  expect(billingPane.activeSubscriptionTrendPoints['synthetic-geometry']).toBe(3);
  delete billingPane.activeSubscriptionTrendPoints['synthetic-geometry'];
});
