// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadComposerPreference } from '$lib/stores/composer-preferences';
import type { ModelSpeedTier } from '@koryphaios/shared';

const FAST_TIER: ModelSpeedTier = {
  id: 'fast',
  label: 'Fast',
  description: 'Test fast tier.',
};

const { catalog } = vi.hoisted(() => ({
  catalog: {
    name: 'devin',
    id: 'claude-opus-5-5',
    label: 'Claude Opus 5.5',
    reasoningLevels: ['low', 'medium', 'high'] as string[] | undefined,
    speedTiers: [{ id: 'fast', label: 'Fast', description: 'Test fast tier.' }] as
      ModelSpeedTier[] | undefined,
  },
}));

vi.mock('$lib/api.svelte', () => ({ apiFetch: vi.fn(async () => new Response('{}')) }));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('./icons/ProviderIcon.svelte', async () => ({
  default: (await import('lucide-svelte/icons/circle')).default,
}));
vi.mock('$lib/stores/websocket.svelte', () => ({
  wsStore: {
    get providers() {
      return [
        {
          name: catalog.name,
          enabled: true,
          authenticated: true,
          models: [catalog.id, 'plain-model'],
          allAvailableModels: [
            {
              id: catalog.id,
              name: catalog.label,
              reasoningLevels: catalog.reasoningLevels,
              speedTiers: catalog.speedTiers,
            },
            { id: 'plain-model', name: 'Plain Model' },
          ],
        },
      ];
    },
    feed: [],
    setYoloMode: vi.fn(),
    contextUsage: null,
  },
}));
vi.mock('$lib/stores/sessions.svelte', () => ({ sessionStore: { activeSessionId: null } }));
vi.mock('$lib/stores/project.svelte', () => ({ projectStore: { currentPath: null } }));
vi.mock('$lib/stores/goals.svelte', () => ({
  goalStore: { goals: [], loaded: true, refresh: vi.fn(), selectedGoalId: '' },
}));
vi.mock('$lib/stores/goal-display.svelte', () => ({
  goalDisplayStore: { composer: false, update: vi.fn() },
}));
vi.mock('$lib/utils/now-signal.svelte', () => ({
  useNow: () => ({ now: Date.now(), unsubscribe: vi.fn() }),
  useSecondClock: () => ({ now: Date.now(), unsubscribe: vi.fn() }),
}));
vi.mock('$lib/stores/agent-settings.svelte', () => ({
  agentSettingsStore: { settings: {}, loadSettings: vi.fn() },
}));

import CommandInput from './CommandInput.svelte';
import { desktopCustomization } from '$lib/stores/desktop-customization.svelte';

const model = 'devin:claude-opus-5-5';
function composer(selectedModel: string = model) {
  const onSend = vi.fn((..._args: unknown[]) => true);
  const result = render(CommandInput, {
    onSend,
    selectedModel,
    disableModelPreviewRequests: true,
    draftKey: 'fast-mode-test',
  });
  return { ...result, onSend };
}

describe('composer speed-tier control', () => {
  beforeEach(() => {
    localStorage.clear();
    catalog.reasoningLevels = ['low', 'medium', 'high'];
    catalog.speedTiers = [FAST_TIER];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
  });

  it('applies live composer appearance and inserts a draft only on click', async () => {
    const {onSend} = composer();
    const input = screen.getByTestId('composer-input') as HTMLTextAreaElement;
    await fireEvent.input(input,{target:{value:'Existing '}});
    desktopCustomization.apply({revision:2,current:{
      composer:{placeholder:'Write here',fontSize:19},
      buttons:[{label:'Review',action:'insert',text:'draft'}],
    }});
    try {
      const button = await screen.findByRole('button',{name:/Review · Insert draft/});
      await waitFor(()=>expect(button).not.toBeDisabled());
      expect(input.value).toBe('Existing ');
      expect(input.style.fontSize).toBe('19px');
      await fireEvent.click(button);
      expect(input.value).toBe('Existing draft');
      expect(onSend).not.toHaveBeenCalled();
      desktopCustomization.apply({revision:1,current:{}});
      expect(desktopCustomization.current.buttons).toHaveLength(1);
    } finally {
      desktopCustomization.apply({revision:3,current:{}});
    }
  });

  it('replaces selected draft text and moves the caret after the insert', async () => {
    const { onSend } = composer();
    const input = screen.getByTestId('composer-input') as HTMLTextAreaElement;
    const revision = desktopCustomization.state.revision + 1;
    desktopCustomization.apply({
      revision,
      current: { buttons: [{ label: 'Insert', action: 'insert', text: 'new' }] },
    });
    try {
      const button = await screen.findByRole('button', { name: /Insert · Insert draft/ });
      await waitFor(() => expect(button).not.toBeDisabled());
      await fireEvent.input(input, { target: { value: 'the old draft' } });
      input.setSelectionRange(4, 7);
      await fireEvent.click(button);
      expect(input.value).toBe('the new draft');
      expect(input.selectionStart).toBe(7);
      expect(input.selectionEnd).toBe(7);
      expect(input).toHaveFocus();
      expect(onSend).not.toHaveBeenCalled();
    } finally {
      desktopCustomization.apply({ revision: revision + 1, current: {} });
    }
  });

  it('opens settings and the model picker from custom buttons with a disabled composer', async () => {
    const onOpenSettings = vi.fn();
    const revision = desktopCustomization.state.revision + 1;
    desktopCustomization.apply({
      revision,
      current: {
        buttons: [
          { label: 'Usage', action: 'settings', section: 'billing' },
          { label: 'Models', action: 'models' },
          { label: 'Insert', action: 'insert', text: 'draft' },
        ],
      },
    });
    try {
      render(CommandInput, {
        onSend: vi.fn(),
        disabled: true,
        onOpenSettings,
        disableModelPreviewRequests: true,
      });
      const usage = screen.getByRole('button', { name: /Usage · Open settings/ });
      expect(usage).not.toBeDisabled();
      expect(screen.getByRole('button', { name: /Insert · Insert draft/ })).toBeDisabled();
      await fireEvent.click(usage);
      expect(onOpenSettings).toHaveBeenCalledWith('billing');
      await fireEvent.click(screen.getByRole('button', { name: 'Models · Open models' }));
      expect(await screen.findByLabelText('Search quick models')).toBeTruthy();
    } finally {
      desktopCustomization.apply({ revision: revision + 1, current: {} });
    }
  });

  it('cycles Off → Fast → Off on chip-body clicks', async () => {
    composer();
    await screen.findByLabelText('Fast: off');
    await fireEvent.click(screen.getByLabelText('Fast: off'));
    expect(screen.getByLabelText('Fast: on')).toBeTruthy();
    await fireEvent.click(screen.getByLabelText('Fast: on'));
    expect(screen.getByLabelText('Fast: off')).toBeTruthy();
  });

  it('cycles Off → A → B → Off with two tiers', async () => {
    catalog.speedTiers = [
      { id: 'a', label: 'Alpha', description: 'a' },
      { id: 'b', label: 'Beta', description: 'b' },
    ];
    composer();
    await screen.findByLabelText('Service mode: Provider default');
    await fireEvent.click(screen.getByLabelText('Service mode: Provider default'));
    expect(screen.getByLabelText('Service mode: Alpha')).toBeTruthy();
    await fireEvent.click(screen.getByLabelText('Service mode: Alpha'));
    expect(screen.getByLabelText('Service mode: Beta')).toBeTruthy();
    await fireEvent.click(screen.getByLabelText('Service mode: Beta'));
    expect(screen.getByLabelText('Service mode: Provider default')).toBeTruthy();
  });

  it('hides the chip after switching to a model with no tiers', async () => {
    const { rerender } = composer();
    await screen.findByTestId('composer-fast-control');
    await rerender({ selectedModel: 'devin:plain-model' });
    await waitFor(() => expect(screen.queryByTestId('composer-fast-control')).toBeNull());
  });

  it('with one tier, shows no dropdown and just toggles on and off', async () => {
    composer();
    await screen.findByLabelText('Fast: off');
    // Off plus Fast is only two options, so there is no chevron or menu.
    expect(screen.queryByLabelText('Service mode options')).toBeNull();
    expect(screen.queryByRole('menu')).toBeNull();
    await fireEvent.click(screen.getByLabelText('Fast: off'));
    expect(screen.getByLabelText('Fast: on')).toBeTruthy();
    await fireEvent.click(screen.getByLabelText('Fast: on'));
    expect(screen.getByLabelText('Fast: off')).toBeTruthy();
  });

  it('with more than two options, selects a tier directly from the menu and persists it per provider:model', async () => {
    catalog.speedTiers = [
      { id: 'fast', label: 'Fast', description: 'Test fast tier.' },
      { id: 'ultra', label: 'Ultra Fast', description: 'Test ultra tier.' },
    ];
    composer();
    await screen.findByLabelText('Service mode: Provider default');
    // The chevron opens the menu; the body does not.
    await fireEvent.click(screen.getByLabelText('Service mode options'));
    const menu = await screen.findByRole('menu');
    expect(menu.textContent).toContain('Test ultra tier.');
    await fireEvent.click(screen.getByRole('menuitemradio', { name: /Ultra Fast/ }));
    await waitFor(() => expect(loadComposerPreference(model).speedTier).toBe('ultra'));
    expect(screen.getByLabelText('Service mode: Ultra Fast')).toBeTruthy();
    // Selecting Off from the menu stores an explicit off choice.
    await fireEvent.click(screen.getByLabelText('Service mode options'));
    await fireEvent.click(screen.getByRole('menuitemradio', { name: 'Provider default' }));
    await waitFor(() => expect(loadComposerPreference(model).speedTier).toBeNull());
    expect(screen.getByLabelText('Service mode: Provider default')).toBeTruthy();
  });

  it('places the speed control immediately after reasoning effort', async () => {
    composer();
    const reasoning = await screen.findByTestId('composer-reasoning-control');
    const speed = screen.getByTestId('composer-fast-control');
    const fallback = screen.getByTestId('composer-fallback-control');
    expect(reasoning.nextElementSibling).toBe(speed);
    expect(reasoning.compareDocumentPosition(speed) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(speed.compareDocumentPosition(fallback) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('still shows the speed control for a capable model with no reasoning effort control', async () => {
    catalog.reasoningLevels = [];
    catalog.speedTiers = [
      { id: 'fast', label: 'Fast', description: '2x speed, increased usage' },
      { id: 'ultrafast', label: 'Ultrafast', description: 'Fastest responses' },
    ];
    composer();
    const speed = await screen.findByTestId('composer-fast-control');
    const fallback = screen.getByTestId('composer-fallback-control');
    expect(screen.queryByTestId('composer-reasoning-control')).toBeNull();
    expect(speed.compareDocumentPosition(fallback) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('sends Ultrafast and Fast from the Codex speed menu and omits when Off', async () => {
    catalog.speedTiers = [
      { id: 'fast', label: 'Fast', description: '2x speed, increased usage' },
      { id: 'ultrafast', label: 'Ultrafast', description: 'Fastest responses' },
    ];
    const { onSend } = composer();
    const input = await screen.findByTestId('composer-input');
    await fireEvent.click(screen.getByLabelText('Service mode options'));
    await fireEvent.click(screen.getByRole('menuitemradio', { name: /Ultrafast/ }));
    await waitFor(() => expect(screen.getByLabelText('Service mode: Ultrafast')).toBeTruthy());
    await fireEvent.input(input, { target: { value: 'Ship ultrafast' } });
    await fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0]?.[4]).toBe('ultrafast');
  });

  it('sends the selected speedTier in the send payload', async () => {
    const { onSend } = composer();
    const input = await screen.findByTestId('composer-input');
    await fireEvent.click(screen.getByLabelText('Fast: off'));
    expect(screen.getByLabelText('Fast: on')).toBeTruthy();
    await fireEvent.input(input, { target: { value: 'Ship it' } });
    await fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0]?.[4]).toBe('fast');
  });

  it('omits the speedTier in the send payload when Off', async () => {
    const { onSend } = composer();
    const input = await screen.findByTestId('composer-input');
    await screen.findByLabelText('Fast: off');
    await fireEvent.input(input, { target: { value: 'Ship it standard' } });
    await fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0]?.[4]).toBeUndefined();
  });

  it('clears a stale speedTier when switching to a model without speed options', async () => {
    catalog.speedTiers = [
      { id: 'fast', label: 'Fast', description: 'Test fast tier.' },
      { id: 'ultrafast', label: 'Ultrafast', description: 'Test ultrafast tier.' },
    ];
    const { onSend, rerender } = composer();
    const input = await screen.findByTestId('composer-input');
    await fireEvent.click(screen.getByLabelText('Service mode options'));
    const menu = await screen.findByRole('menu');
    await fireEvent.click(screen.getByRole('menuitemradio', { name: /Ultrafast/ }));
    await waitFor(() => expect(screen.getByLabelText('Service mode: Ultrafast')).toBeTruthy());

    await rerender({ selectedModel: 'devin:plain-model' });
    await waitFor(() => expect(screen.queryByTestId('composer-fast-control')).toBeNull());
    await fireEvent.input(input, { target: { value: 'After model switch' } });
    await fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0]?.[1]).toBe('devin:plain-model');
    expect(onSend.mock.calls[0]?.[4]).toBeUndefined();
    expect(loadComposerPreference('devin:plain-model').speedTier ?? null).toBeNull();
  });

  it('shows the declared default once and sends arbitrary alternate service IDs unchanged', async () => {
    catalog.speedTiers = [
      { id: 'standby-v3', label: 'Economy queue', description: 'Queued capacity' },
      { id: 'normal-v2', label: 'Standard processing', description: 'Regular service', default: true },
      { id: 'performance-beta', label: 'Ultra Fast', description: 'Dedicated capacity' },
    ];
    const { onSend } = composer();
    const input = await screen.findByTestId('composer-input');
    expect(screen.getByLabelText('Service mode: Standard processing')).toBeTruthy();
    await fireEvent.click(screen.getByLabelText('Service mode options'));
    expect(screen.getAllByRole('menuitemradio')).toHaveLength(3);
    const economy = screen.getByRole('menuitemradio', { name: /Economy queue/ });
    await fireEvent.click(economy);
    await fireEvent.input(input, { target: { value: 'Use queued service' } });
    await fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0]?.[4]).toBe('standby-v3');
    await fireEvent.click(screen.getByLabelText('Service mode options'));
    await fireEvent.click(screen.getByRole('menuitemradio', { name: /Standard processing/ }));
    await fireEvent.input(input, { target: { value: 'Use default service' } });
    await fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(onSend.mock.calls[1]?.[4]).toBeUndefined();
  });
});
