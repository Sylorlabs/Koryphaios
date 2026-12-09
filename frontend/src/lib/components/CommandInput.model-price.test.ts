// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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
          name: 'openrouter',
          enabled: true,
          authenticated: true,
          models: [],
          allAvailableModels: [
            {
              id: 'priced',
              name: 'Priced model',
              costPerMInputTokens: 3,
              costPerMOutputTokens: 15,
            },
            { id: 'unpriced', name: 'Unpriced model' },
            {
              id: 'generic',
              name: 'Generic model',
              costPerMInputTokens: 1,
              costPerMOutputTokens: 2,
              isGeneric: true,
            },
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

describe('model picker prices', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
  });

  it('shows the catalog price per 1M tokens and says "price unknown" otherwise', async () => {
    const { container } = render(CommandInput, {
      onSend: vi.fn(() => true),
      selectedModel: 'openrouter:priced',
      disableModelPreviewRequests: true,
      draftKey: 'model-price-test',
    });
    await fireEvent.click(container.querySelector('.model-picker-trigger') as HTMLElement);
    const prices = screen
      .getAllByTestId('model-picker-price')
      .map((node) => node.textContent?.trim());
    expect(prices).toEqual(['$3 / $15 per 1M', 'price unknown', 'price unknown']);
  });
});
