import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, expect, test, vi } from 'vitest';
import type { ProviderMemoryAccount } from '@koryphaios/shared';
import { publishRealtimeEvent } from '$lib/stores/realtime-bus';
import ProviderMemory from './ProviderMemory.svelte';

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('$lib/api.svelte', () => ({ apiFetch: mocks.apiFetch }));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('../../icons/ProviderIcon.svelte', async () => ({
  default: (await import('lucide-svelte/icons/box')).default,
}));

afterEach(() => {
  cleanup();
  mocks.apiFetch.mockReset();
});

test.each([
  ['api', 'Balance'],
  ['agent', 'Agent note'],
] as const)(
  'reads, edits and clears %s entries without invoking live billing',
  async (source, label) => {
    const account: ProviderMemoryAccount = {
      provider: 'openrouter',
      accountRef: 'abcd1234',
      label: 'Work',
      active: true,
      entries: [
        {
          id: 'observed',
          source,
          body: '$0.42 available',
          observedAt: 1000,
          expiresAt: source === 'api' ? 2000 : null,
        },
      ],
    };
    const writes: unknown[] = [];
    mocks.apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      expect(url).toBe('/api/billing/provider-memory');
      if (init?.method === 'POST') {
        const payload = JSON.parse(String(init.body));
        writes.push(payload);
        account.entries = payload.body
          ? [
              {
                id: 'updated',
                source: 'user',
                body: payload.body,
                observedAt: 3000,
                expiresAt: null,
              },
            ]
          : [];
        return Response.json({ ok: true });
      }
      return Response.json({ ok: true, accounts: [account] });
    });
    render(ProviderMemory, { revision: null, getProviderDisplayLabel: () => 'OpenRouter' });
    const heading = await screen.findByText('OpenRouter');
    await fireEvent.click(heading.closest('summary')!);
    expect(screen.getByText(new RegExp(`^${label} ·`))).toBeTruthy();
    if (source === 'api') expect(screen.getByText(/Stale since/)).toBeTruthy();
    await fireEvent.click(screen.getByText('Edit'));
    const input = screen.getByLabelText('Account note') as HTMLTextAreaElement;
    expect(input.value).toBe('$0.42 available');
    await fireEvent.input(input, { target: { value: 'Free tier only' } });
    await fireEvent.click(screen.getByText('Save note'));
    await screen.findByText(/Your note/);
    await fireEvent.click(screen.getByText('Clear'));
    expect(writes).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await fireEvent.click(screen.getByText('Confirm clear'));
    await waitFor(() => expect(screen.queryByText(/Your note/)).toBeNull());
    expect(writes).toEqual([
      { provider: 'openrouter', accountRef: 'abcd1234', id: 'observed', body: 'Free tier only' },
      { provider: 'openrouter', accountRef: 'abcd1234', id: 'updated', body: '' },
    ]);
  },
);

test.each(['realtime update', 'save conflict'] as const)(
  'preserves the draft and blocks stale writes after a %s',
  async (reason) => {
    const account: ProviderMemoryAccount = {
      provider: 'openrouter',
      accountRef: 'abcd1234',
      active: true,
      entries: [
        { id: 'original', source: 'agent', body: 'Free tier', observedAt: 1000, expiresAt: null },
      ],
    };
    const post = vi.fn(() => Response.json({ ok: false }, { status: 409 }));
    mocks.apiFetch.mockImplementation(async (_url, init?: RequestInit) =>
      init?.method === 'POST' ? post() : Response.json({ ok: true, accounts: [account] }),
    );
    const { unmount } = render(ProviderMemory, {
      revision: null,
      getProviderDisplayLabel: () => 'OpenRouter',
    });
    const heading = await screen.findByText('OpenRouter');
    const summary = heading.closest('summary')!;
    await fireEvent.click(summary);
    await fireEvent.click(screen.getByText('Edit'));
    const input = screen.getByLabelText('Account note') as HTMLTextAreaElement;
    expect(input).toHaveFocus();
    const save = screen.getByRole<HTMLButtonElement>('button', { name: 'Save note' });
    await fireEvent.input(input, { target: { value: 'My unsaved changes' } });
    account.entries = [
      { ...account.entries[0], id: 'replacement', body: 'Check quota before switching' },
    ];

    const notify = (scope: string) =>
      publishRealtimeEvent({ type: 'desktop.settings.updated', payload: { scope }, timestamp: 1 });

    notify('appearance');
    expect(mocks.apiFetch).toHaveBeenCalledOnce();
    if (reason === 'realtime update') {
      notify('providerMemory');
    } else {
      await fireEvent.click(save);
    }
    await screen.findByText('This entry changed or was cleared. Your draft is still here.');
    expect(input.value).toBe('My unsaved changes');
    expect(save.disabled).toBe(true);
    await fireEvent.click(save);
    expect(post).toHaveBeenCalledTimes(reason === 'realtime update' ? 0 : 1);
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(summary).toHaveFocus();
    const calls = mocks.apiFetch.mock.calls.length;
    unmount();
    notify('providerMemory');
    expect(mocks.apiFetch).toHaveBeenCalledTimes(calls);
  },
);

test('an empty account list never falls back to the provider catalog', async () => {
  mocks.apiFetch.mockResolvedValue(Response.json({ ok: true, accounts: [] }));
  render(ProviderMemory, { revision: null, getProviderDisplayLabel: () => 'Inactive' });
  await screen.findByText(/No connected accounts/);
  expect(screen.queryByText('Inactive')).toBeNull();
});
