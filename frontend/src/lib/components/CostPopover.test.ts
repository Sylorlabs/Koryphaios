// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));

vi.mock('$lib/api.svelte', async () => {
  const actual = await vi.importActual<typeof import('$lib/api.svelte')>('$lib/api.svelte');
  return { ...actual, apiFetch: fetchMock };
});
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));

import CostPopover from './CostPopover.svelte';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const now = Date.now();
const routes: Record<string, unknown> = {
  '/api/billing/session/chat-1': {
    ok: true,
    summary: {
      spendUsd: 0.42,
      hasKnownCost: true,
      pricingIncomplete: false,
      hasMeteredUsage: true,
      hasSubscriptionUsage: false,
      providers: [
        {
          name: 'anthropic',
          spendUsd: 0.42,
          tokensIn: 100,
          tokensOut: 50,
          models: [{ model: 'claude-x', spendUsd: 0.42, tokensIn: 100, tokensOut: 50 }],
        },
      ],
    },
  },
  '/api/billing/summary': {
    ok: true,
    analytics: {
      windows: {
        '24h': {
          totalSpendUsd: 1.5,
          hasKnownSpend: true,
          totals: { tokens: 10 },
          byProvider: [{ name: 'openai', spendUsd: 1.5, tokensIn: 5, tokensOut: 5 }],
          byModel: [],
        },
        '30d': {
          totalSpendUsd: 12,
          hasKnownSpend: true,
          totals: { tokens: 10 },
          byProvider: [{ name: 'openai', spendUsd: 12, tokensIn: 5, tokensOut: 5 }],
          byModel: [],
        },
      },
    },
    subscriptions: [],
  },
  '/api/billing/live': {
    ok: true,
    cliUsage: [
      {
        provider: 'devin',
        available: true,
        quotas: [{ label: 'Weekly quota', usedPercent: 38, resetsAt: null }],
      },
    ],
    sourceHealth: { cliUsage: { updatedAt: now - 5 * 60_000 } },
  },
  '/api/spend-caps/status': {
    ok: true,
    caps: { enabled: true, globalHourlyCents: 0, globalDailyCents: 1000, perRequestCents: 0 },
    globalStats: {
      hour: { totalCostCents: 0 },
      day: { totalCostCents: 250 },
      month: { totalCostCents: 0 },
    },
  },
};

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => {
    const key = url.replace(/\?refresh=1$/, '');
    return key in routes ? json(routes[key]) : json({ ok: false, error: 'nope' }, 404);
  });
});
afterEach(() => cleanup());

describe('usage and cost popover', () => {
  it('loads nothing until opened', () => {
    render(CostPopover, { sessionId: 'chat-1' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows this chat's spend, windows, cap progress and quota freshness from the existing routes", async () => {
    const onOpenBilling = vi.fn();
    render(CostPopover, { sessionId: 'chat-1', onOpenBilling });
    await fireEvent.click(screen.getByRole('button', { name: 'Usage and cost' }));
    const popover = await screen.findByTestId('cost-popover');
    await waitFor(() =>
      expect(within(popover).getByTestId('spend-session').textContent).toContain('$0.42'),
    );
    expect(fetchMock.mock.calls.map(([url]) => url).sort()).toEqual([
      '/api/billing/live',
      '/api/billing/session/chat-1',
      '/api/billing/summary',
      '/api/spend-caps/status',
    ]);
    expect(within(popover).getByTestId('spend-last24h').textContent).toContain('$1.5');
    expect(within(popover).getByTestId('spend-last30d').textContent).toContain('$12');
    expect(within(popover).getByTestId('spend-breakdown').textContent).toContain('claude-x');
    await fireEvent.click(within(popover).getByTestId('spend-last24h'));
    expect(within(popover).getByTestId('spend-breakdown').textContent).toContain('openai');

    const cap = within(popover).getByTestId('cap-global_daily');
    expect(cap.textContent).toContain('$2.5 of $10');
    expect(within(cap).getByRole('progressbar').getAttribute('aria-valuenow')).toBe('25');

    expect(within(popover).getByTestId('quota-row').textContent?.trim()).toBe(
      'devin 62% weekly quota left · 5 min ago',
    );

    await fireEvent.click(within(popover).getByRole('button', { name: /Open billing settings/ }));
    expect(onOpenBilling).toHaveBeenCalled();
  });

  it('says when a source fails instead of showing zeros', async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url === '/api/billing/summary'
        ? json({ ok: false, error: 'down' }, 500)
        : json(routes[url.replace(/\?refresh=1$/, '')]),
    );
    render(CostPopover, { sessionId: null });
    await fireEvent.click(screen.getByRole('button', { name: 'Usage and cost' }));
    const popover = await screen.findByTestId('cost-popover');
    await waitFor(() =>
      expect(within(popover).getByText('Some billing sources did not answer.')).toBeTruthy(),
    );
    expect(within(popover).queryByTestId('spend-session')).toBeNull();
    expect(within(popover).getByTestId('spend-last24h').textContent).toContain('unavailable');
  });
});
