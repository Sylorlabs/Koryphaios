import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import CustomProviderForm from './CustomProviderForm.svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { providersStore } from '$lib/stores/providers.svelte';
import { providersPane } from './providers-pane-state.svelte';

vi.mock('$lib/stores/providers.svelte', () => ({
  cliLoginProviders: new Set(),
  providersStore: { addCustomProvider: vi.fn() },
}));

const draft = { label: 'Demo', baseUrl: 'https://example.invalid/v1', kind: 'anthropic' };

afterEach(() => {
  cleanup();
  providersPane.resetCustomProviderForm();
  providersPane.showAddCustom = false;
  vi.clearAllMocks();
});

describe('manager provider setup', () => {
  it('prefills public fields, waits for local input and requires catalog verification', async () => {
    expect(providersPane.prepareCustomProvider({ ...draft, apiKey: 'ignored' })).toBe(true);
    expect(providersPane.showAddCustom).toBe(true);
    expect(providersPane.customForm.apiKey).toBe('');
    expect(providersStore.addCustomProvider).not.toHaveBeenCalled();
    render(CustomProviderForm);
    expect(screen.getByDisplayValue(draft.baseUrl)).toBeTruthy();
    expect(screen.queryByLabelText(/^Models/)).toBeNull();
    const key = screen.getByLabelText(/^API key/) as HTMLInputElement;
    expect(key.type).toBe('password');
    await fireEvent.input(key, { target: { value: 'entered locally' } });
    expect(
      providersPane.prepareCustomProvider({ ...draft, baseUrl: 'https://other.invalid' }),
    ).toBe(false);
    vi.mocked(providersStore.addCustomProvider).mockResolvedValueOnce({
      ok: false,
      canSaveUnverified: true,
    });
    await providersPane.addCustomProvider(true);
    expect(providersStore.addCustomProvider).toHaveBeenCalledWith(
      expect.objectContaining({ ...draft, apiKey: 'entered locally', allowUnverified: false }),
    );
    expect(providersPane.customCanSaveUnverified).toBe(false);
    vi.mocked(providersStore.addCustomProvider).mockResolvedValueOnce({ ok: true });
    await fireEvent.click(screen.getByRole('button', { name: 'Check catalog & add provider' }));
    expect(providersPane.showAddCustom).toBe(false);
    expect(providersPane.setupRequest).toBeNull();
    expect(providersPane.customForm.apiKey).toBe('');
  });

  it('rejects embedded credentials and preserves a hidden draft', () => {
    expect(
      providersPane.prepareCustomProvider({
        ...draft,
        baseUrl: 'https://user:key@example.invalid',
      }),
    ).toBe(false);
    providersPane.customForm.headers = 'X-Test: local';
    expect(providersPane.prepareCustomProvider(draft)).toBe(false);
    expect(providersPane.customForm.baseUrl).toBe('');
    expect(providersPane.customForm.headers).toBe('X-Test: local');
  });
});


describe('manual custom endpoint type', () => {
  it('restores Add custom provider and forwards exactly one explicitly selected protocol', async () => {
    vi.mocked(providersStore.addCustomProvider).mockResolvedValue({ok:false,error:'Synthetic endpoint unavailable'});
    const openAcp = vi.fn();
    render(CustomProviderForm, {onOpenAcp:openAcp});
    await fireEvent.click(screen.getByRole('button',{name:/Add a custom provider/}));
    const type = screen.getByRole('combobox',{name:'Endpoint type'});
    expect(type.textContent).toContain('Auto-detect');
    await fireEvent.click(type);
    await fireEvent.click(screen.getByRole('option',{name:'Anthropic compatible'}));
    expect(providersPane.customForm.kind).toBe('anthropic');
    expect(providersPane.customForm.adapter).toBe('');
    await fireEvent.click(type);
    await fireEvent.click(screen.getByRole('option',{name:'Ollama native'}));
    expect(providersPane.customForm.kind).toBe('');
    expect(providersPane.customForm.adapter).toBe('ollama');
    expect(providersStore.addCustomProvider).not.toHaveBeenCalled();
    await fireEvent.input(screen.getByLabelText('Display name'),{target:{value:'Synthetic'}});
    await fireEvent.input(screen.getByLabelText('Base URL'),{target:{value:'https://endpoint.invalid'}});
    await fireEvent.click(screen.getByRole('button',{name:'Check catalog & add provider'}));
    expect(providersStore.addCustomProvider).toHaveBeenCalledWith(expect.objectContaining({kind:undefined,adapter:'ollama',baseUrl:'https://endpoint.invalid',allowUnverified:false}));
    await fireEvent.click(screen.getByRole('button',{name:/Add an ACP agent instead/}));
    expect(openAcp).toHaveBeenCalledOnce();
    expect(providersPane.customForm.baseUrl).toBe('https://endpoint.invalid');
  });
});
