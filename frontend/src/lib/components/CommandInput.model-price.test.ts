// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContextMeterUsage } from '$lib/utils/context-segments';

const context = vi.hoisted(() => ({
  sessionId: null as string | null,
  usage: null as ContextMeterUsage | null,
  begin: vi.fn(),
  clear: vi.fn(),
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
            { id: 'unpriced', name: 'Unpriced model', contextWindow: 2_048, contextVerified: true },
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
    get contextUsage() {
      return context.usage;
    },
    beginManagerContextPreview: context.begin,
    clearManagerContextPreview: context.clear,
  },
}));
vi.mock('$lib/stores/sessions.svelte', () => ({
  sessionStore: {
    sessions: [],
    get activeSessionId() {
      return context.sessionId;
    },
  },
}));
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

async function showSmallerWindowDialog(onExecuteCommand = vi.fn()) {
  context.sessionId = 'model-overflow-chat';
  context.usage = { used: 8_000, max: 10_000, isReliable: true, provider: 'openai' };
  const { container } = render(CommandInput, {
    onSend: vi.fn(() => true),
    onExecuteCommand,
    selectedModel: 'openrouter:priced',
    disableModelPreviewRequests: true,
    draftKey: 'model-overflow-chat',
  });
  const picker = container.querySelector<HTMLButtonElement>('.model-picker-trigger')!;
  await fireEvent.click(picker);
  await fireEvent.click(screen.getByText('Unpriced model'));
  return { picker, onExecuteCommand };
}

describe('model picker prices', () => {
  beforeEach(() => {
    localStorage.clear();
    context.sessionId = null;
    context.usage = null;
    context.begin.mockClear();
    context.clear.mockClear();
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

  it('can select a smaller model and keep the current chat after the context warning', async () => {
    const { picker, onExecuteCommand } = await showSmallerWindowDialog();
    expect(screen.getByRole('alertdialog', { name: 'Context too large for model' })).toBeTruthy();
    await fireEvent.click(
      screen.getByRole('button', { name: /switch with recent turns and a summary/i }),
    );
    await waitFor(() => expect(picker.textContent).toContain('Unpriced model'));
    expect(context.begin).toHaveBeenLastCalledWith(
      'model-overflow-chat',
      'openrouter',
      'unpriced',
      2_048,
    );
    expect(onExecuteCommand).not.toHaveBeenCalled();
  });

  it('can compact with the current model before switching to a smaller window', async () => {
    const { picker, onExecuteCommand } = await showSmallerWindowDialog();
    await fireEvent.click(screen.getByRole('button', { name: /compact before switching/i }));
    expect(onExecuteCommand).toHaveBeenCalledOnce();
    expect(onExecuteCommand).toHaveBeenCalledWith('/compact');
    expect(picker.textContent).toContain('Priced model');
  });

  it('does not compact a different chat if the dialog outlives the original selection', async () => {
    const { onExecuteCommand } = await showSmallerWindowDialog();
    context.sessionId = 'other-chat';
    await fireEvent.click(screen.getByRole('button', { name: /compact before switching/i }));
    expect(onExecuteCommand).not.toHaveBeenCalled();
  });

  it('keeps the worker model from changing the manager context preview', async () => {
    context.sessionId = 'worker-model-chat';
    const { container } = render(CommandInput, {
      onSend: vi.fn(() => true),
      selectedModel: 'openrouter:priced',
      forcedModel: 'openrouter:unpriced',
      targetAgentId: 'worker',
      disableModelPreviewRequests: true,
      draftKey: 'worker-model-chat',
    });
    const picker = container.querySelector<HTMLButtonElement>('.model-picker-trigger')!;
    await waitFor(() => expect(picker.textContent).toContain('Unpriced model'));
    expect(context.begin).not.toHaveBeenCalled();
  });

  it('does not clear saved context while the composer has no model selection', () => {
    context.sessionId = 'restoring-model-chat';
    render(CommandInput, {
      onSend: vi.fn(() => true),
      disableModelPreviewRequests: true,
      draftKey: 'restoring-model-chat',
    });
    expect(context.clear).not.toHaveBeenCalled();
  });
});
