// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { loadComposerSessionState } from '$lib/stores/composer-session-state';
import { previewPreferenceStorage } from '$lib/utils/preview-preference-storage';

const mocks = vi.hoisted(() => {
  vi.stubEnv('VITE_KORY_PUBLIC_PREVIEW', '1');
  return {
    apiFetch: vi.fn(async (..._args: unknown[]) => new Response('{}')),
    beginManagerContextPreview: vi.fn(),
    applyManagerContextPreview: vi.fn(),
  };
});
vi.mock('$lib/demo.svelte', () => ({
  isDemoMode: true,
  isPublicPreview: true,
  isGuidedDemo: false,
  isFullDemo: false,
  demoVariant: 'preview',
}));
vi.mock('$lib/api.svelte', () => ({ apiFetch: mocks.apiFetch }));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('./icons/ProviderIcon.svelte', async () => ({
  default: (await import('lucide-svelte/icons/circle')).default,
}));
vi.mock('$lib/stores/websocket.svelte', () => ({
  wsStore: {
    providers: [
      {
        name: 'codex',
        enabled: true,
        authenticated: true,
        models: ['gpt-6.3-astra', 'gpt-6.2-sol'],
        allAvailableModels: [
          {
            id: 'gpt-6.3-astra',
            name: 'GPT-6.3 Astra',
            reasoningLevels: ['low', 'medium', 'high'],
          },
          { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', reasoningLevels: ['low', 'medium', 'high'] },
        ],
      },
    ],
    feed: [],
    setYoloMode: vi.fn(),
    beginManagerContextPreview: mocks.beginManagerContextPreview,
    applyManagerContextPreview: mocks.applyManagerContextPreview,
    contextUsage: { isReliable: false, cachedInputTokens: 0 },
  },
}));
vi.mock('$lib/stores/sessions.svelte', () => ({
  sessionStore: { activeSessionId: 'pv-models', sessions: [] },
}));
vi.mock('$lib/stores/project.svelte', () => ({ projectStore: { currentPath: '/demo/Northstar' } }));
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

const desktopKey = 'koryphaios-composer-session-state-v1';
const astra = 'codex:gpt-6.3-astra';
const sol = 'codex:gpt-6.2-sol';

afterEach(() => {
  cleanup();
  previewPreferenceStorage()?.clear();
  localStorage.removeItem(desktopKey);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('restores actual model and reasoning controls from the selected sample chat only', async () => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  previewPreferenceStorage()?.clear();
  const desktop = JSON.stringify({
    'pv-chart': { model: 'codex:desktop-only', reasoningLevel: 'low' },
  });
  localStorage.setItem(desktopKey, desktop);
  const { rerender, unmount } = render(CommandInput, {
    onSend: vi.fn(() => true),
    sessionId: 'pv-models',
    draftKey: 'pv-models',
    initialModel: astra,
    initialReasoningLevel: 'medium',
    disableModelPreviewRequests: true,
  });
  const model = () => screen.getByTestId('composer-model-control').textContent;
  await waitFor(() => expect(model()).toContain('GPT-6.3 Astra'));
  expect(screen.getByRole('button', { name: 'Reasoning: Medium' })).toBeTruthy();
  await waitFor(() =>
    expect(mocks.beginManagerContextPreview).toHaveBeenLastCalledWith(
      'pv-models',
      'codex',
      'gpt-6.3-astra',
      undefined,
    ),
  );

  await fireEvent.click(within(screen.getByTestId('composer-model-control')).getByRole('button'));
  await fireEvent.click(
    within(await screen.findByRole('listitem', { name: 'GPT-6.2 Sol' })).getByRole('button', {
      name: /GPT-6.2 Sol/,
    }),
  );
  await waitFor(() => expect(model()).toContain('GPT-6.2 Sol'));
  await waitFor(() =>
    expect(mocks.beginManagerContextPreview).toHaveBeenLastCalledWith(
      'pv-models',
      'codex',
      'gpt-6.2-sol',
      undefined,
    ),
  );
  await fireEvent.click(screen.getByRole('button', { name: 'Reasoning: Medium' }));
  await fireEvent.click(
    within(screen.getByRole('listitem', { name: 'High' })).getByRole('button', { name: /^High\b/ }),
  );
  await waitFor(() =>
    expect(loadComposerSessionState('pv-models')).toMatchObject({
      model: sol,
      reasoningLevel: 'high',
    }),
  );

  // The same mounted component switches owners just as the actual page does.
  await rerender({ sessionId: 'pv-chart', draftKey: 'pv-chart' });
  await waitFor(() => expect(model()).toContain('GPT-6.3 Astra'));
  expect(screen.getByRole('button', { name: 'Reasoning: Medium' })).toBeTruthy();
  expect(loadComposerSessionState('pv-chart')).toMatchObject({
    model: astra,
    reasoningLevel: 'medium',
  });
  await waitFor(() =>
    expect(mocks.beginManagerContextPreview).toHaveBeenLastCalledWith(
      'pv-chart',
      'codex',
      'gpt-6.3-astra',
      undefined,
    ),
  );

  await rerender({ sessionId: 'pv-models', draftKey: 'pv-models' });
  await waitFor(() => expect(model()).toContain('GPT-6.2 Sol'));
  expect(screen.getByRole('button', { name: 'Reasoning: High' })).toBeTruthy();
  expect(loadComposerSessionState('pv-chart')).toMatchObject({
    model: astra,
    reasoningLevel: 'medium',
  });
  await waitFor(() =>
    expect(mocks.beginManagerContextPreview).toHaveBeenLastCalledWith(
      'pv-models',
      'codex',
      'gpt-6.2-sol',
      undefined,
    ),
  );
  expect(mocks.applyManagerContextPreview).not.toHaveBeenCalled();
  expect(
    mocks.apiFetch.mock.calls.some(([url]) =>
      typeof url === 'string' ? url.includes('/context/model-preview') : false,
    ),
  ).toBe(false);
  expect(localStorage.getItem(desktopKey)).toBe(desktop);
  unmount();
});
