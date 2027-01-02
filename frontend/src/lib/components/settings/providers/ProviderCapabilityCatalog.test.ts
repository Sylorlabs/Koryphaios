// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import type { ProviderCapabilityView, ModelCapabilityRecord } from '@koryphaios/shared';

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('$lib/api.svelte', () => ({ apiFetch }));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
import ProviderCapabilityCatalog from './ProviderCapabilityCatalog.svelte';

const record = (id: string): ModelCapabilityRecord => ({
  id,
  label: id,
  source: 'provider-catalog',
  availability: 'reported',
  input: { state: 'stated', values: ['text'] },
  output: { state: 'stated', values: ['image'] },
  endpoints: { state: 'stated', values: ['images'] },
  parameters: {
    state: 'stated',
    values: [{ name: 'size', defaultValue: 'auto' }],
  },
});

function view(
  provider: string,
  accountId: string,
  models: ModelCapabilityRecord[],
): ProviderCapabilityView {
  return {
    provider,
    accountId,
    configured: true,
    entitlement: 'unverified',
    evidence: 'provider-metadata',
    catalog: { state: 'fresh', models },
    services: [],
  };
}
function response(data: ProviderCapabilityView) {
  return new Response(JSON.stringify({ ok: true, data }));
}

beforeEach(() => apiFetch.mockReset());

describe('Provider model capability inspector', () => {
  it('loads only on explicit request, shows evidence, filters all model rows, and does not imply entitlement', async () => {
    const models = Array.from({ length: 32 }, (_, n) => record('model-' + n));
    models.push({
      ...record('unknown-output'),
      output: { state: 'unknown' },
      endpoints: { state: 'conflict' },
    });
    apiFetch.mockResolvedValueOnce(response(view('custom:lab', 'account-a', models)));
    render(ProviderCapabilityCatalog, {
      provider: 'custom:lab',
      accountId: 'account-a',
    });
    expect(apiFetch).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole('button', { name: 'Inspect model capabilities' }));
    await screen.findByText(
      'Metadata only. Model access and paid inference are not verified here.',
    );
    expect(apiFetch).toHaveBeenCalledExactlyOnceWith(
      '/api/providers/model-capabilities?provider=custom%3Alab&accountId=account-a',
    );
    expect(screen.getAllByTestId('capability-model')).toHaveLength(30);
    expect(screen.getAllByText('Model parameters: size (default: auto)').length).toBeGreaterThan(0);
    await fireEvent.click(screen.getByRole('button', { name: 'Show more models' }));
    expect(screen.getAllByTestId('capability-model')).toHaveLength(33);
    await fireEvent.input(screen.getByLabelText('Filter models'), {
      target: { value: 'unknown-output' },
    });
    expect(screen.getAllByTestId('capability-model')).toHaveLength(1);
    expect(screen.getByText('Output: Not reported')).toBeTruthy();
    expect(screen.getByText('Request endpoints: Conflicting metadata')).toBeTruthy();
  });

  it('discards an old-account reply and displays only the subsequently requested account', async () => {
    let resolveOld!: (response: Response) => void;
    apiFetch.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveOld = resolve;
        }),
    );
    const { rerender } = render(ProviderCapabilityCatalog, {
      provider: 'custom:lab',
      accountId: 'a',
    });
    await fireEvent.click(screen.getByRole('button', { name: 'Inspect model capabilities' }));
    await rerender({ provider: 'custom:lab', accountId: 'b' });
    resolveOld(response(view('custom:lab', 'a', [record('previous-account-model')])));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Inspect model capabilities' })).toBeEnabled(),
    );
    expect(screen.queryByText('previous-account-model')).toBeNull();
    apiFetch.mockResolvedValueOnce(
      response(view('custom:lab', 'b', [record('current-account-model')])),
    );
    await fireEvent.click(screen.getByRole('button', { name: 'Inspect model capabilities' }));
    expect(await screen.findByText('current-account-model')).toBeTruthy();
    expect(screen.queryByText('previous-account-model')).toBeNull();
  });

  it('shows an explicit adapter preset rather than calling a paid action', async () => {
    apiFetch.mockResolvedValueOnce(
      response({
        provider: 'luma',
        accountId: 'a',
        configured: true,
        entitlement: 'unverified',
        evidence: 'adapter-contract',
        services: [],
        catalog: {
          state: 'contract',
          models: [
            {
              ...record('preset'),
              source: 'adapter-contract',
              availability: 'declared',
              parameters: { state: 'unknown' },
              adapterRoute: {
                endpoint: 'luma-generation',
                surface: 'image',
                input: ['text'],
                output: ['image'],
                forwardedParameters: ['prompt'],
              },
            },
          ],
        },
      }),
    );
    render(ProviderCapabilityCatalog, { provider: 'luma', accountId: 'a' });
    await fireEvent.click(screen.getByRole('button', { name: 'Inspect model capabilities' }));
    expect(await screen.findByText('Adapter preset · entitlement unverified')).toBeTruthy();
    expect(screen.getByText('Adapter forwards: prompt (not confirmed per model)')).toBeTruthy();
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });
});


it('capability panel has stable collapse/reopen and same-scope refresh; verification changes clear old rows without collapsing', async () => {
  const props = {provider:'custom:lab',accountId:'a',endpointVersion:'https://synthetic.invalid',verifiedAt:1};
  apiFetch.mockResolvedValueOnce(response(view('custom:lab','a',[record('old-model')])));
  const {rerender} = render(ProviderCapabilityCatalog,props);
  await fireEvent.click(screen.getByRole('button',{name:'Inspect model capabilities'}));
  expect(await screen.findByText('old-model')).toBeTruthy();
  const close = screen.getByRole('button',{name:'Hide model capabilities'});
  expect(close.getAttribute('aria-expanded')).toBe('true');
  await fireEvent.click(close);
  expect(screen.queryByText('old-model')).toBeNull();
  await fireEvent.click(screen.getByRole('button',{name:'Inspect model capabilities'}));
  expect(screen.getByText('old-model')).toBeTruthy();
  expect(apiFetch).toHaveBeenCalledTimes(1);
  let resolveRefresh!: (response:Response)=>void;
  apiFetch.mockImplementationOnce(()=>new Promise<Response>(r=>{resolveRefresh=r;}));
  await fireEvent.click(screen.getByRole('button',{name:'Refresh model capabilities'}));
  expect(screen.getByText('old-model')).toBeTruthy();
  expect(screen.getByText('Refreshing the previous catalog result…')).toBeTruthy();
  resolveRefresh(response(view('custom:lab','a',[record('new-model')])));
  expect(await screen.findByText('new-model')).toBeTruthy();
  await rerender({...props,verifiedAt:2});
  expect(screen.getByRole('button',{name:'Hide model capabilities'}).getAttribute('aria-expanded')).toBe('true');
  expect(screen.queryByText('new-model')).toBeNull();
  expect(screen.getByText('Catalog changed. Refresh to inspect its current evidence.')).toBeTruthy();
  expect(apiFetch).toHaveBeenCalledTimes(2);
});
