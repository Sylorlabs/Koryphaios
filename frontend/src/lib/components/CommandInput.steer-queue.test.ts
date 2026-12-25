// @vitest-environment jsdom
import { fireEvent, render, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setPlatformForTesting } from '$lib/utils/platform';

vi.mock('$lib/api.svelte', () => ({ apiFetch: vi.fn(async () => new Response('{}')) }));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('./icons/ProviderIcon.svelte', async () => ({
  default: (await import('lucide-svelte/icons/circle')).default,
}));
vi.mock('$lib/stores/websocket.svelte', () => ({
  wsStore: {
    providers: [{ name: 'openai', enabled: true, authenticated: true, models: ['test-model'] }],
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

function composer(isRunning: boolean) {
  const onSend = vi.fn((..._args: unknown[]) => true);
  const onSteer = vi.fn((..._args: unknown[]) => true);
  const result = render(CommandInput, {
    onSend,
    onSteer,
    isRunning,
    selectedModel: 'openai:test-model',
    disableModelPreviewRequests: true,
    draftKey: 'steer-queue-test',
  });
  return { ...result, onSend, onSteer, input: result.container.querySelector('textarea')! };
}

async function typeAndPress(
  input: HTMLTextAreaElement,
  init: KeyboardEventInit,
  text = 'Change the plan',
) {
  await fireEvent.input(input, { target: { value: text } });
  await fireEvent.keyDown(input, { key: 'Enter', ...init });
}

describe('composer Enter steer and queue shortcuts', () => {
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

  afterEach(() => {
    setPlatformForTesting(null);
  });

  it('steers a live run on plain Enter and keeps both actions visible', async () => {
    const { input, onSend, onSteer, container } = composer(true);
    await fireEvent.input(input, { target: { value: 'Change the plan' } });
    expect(container.querySelector('[data-testid="composer-queue-now"]')).not.toBeNull();
    expect(
      container.querySelector('[data-testid="composer-primary-action"]')?.textContent,
    ).toContain('Steer');
    await fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onSteer).toHaveBeenCalledTimes(1));
    expect(onSteer.mock.calls[0][0]).toBe('Change the plan');
    expect(onSend).not.toHaveBeenCalled();
  });

  it('queues on Command+Enter on macOS', async () => {
    setPlatformForTesting('mac');
    const { input, onSend, onSteer } = composer(true);
    await typeAndPress(input, { metaKey: true });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][0]).toBe('Change the plan');
    expect(onSteer).not.toHaveBeenCalled();
  });

  it('queues on Control+Enter on macOS too', async () => {
    setPlatformForTesting('mac');
    const { input, onSend, onSteer } = composer(true);
    await typeAndPress(input, { ctrlKey: true });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSteer).not.toHaveBeenCalled();
  });

  it('queues on Control+Enter on non-macOS platforms', async () => {
    setPlatformForTesting('linux');
    const { input, onSend, onSteer } = composer(true);
    await typeAndPress(input, { ctrlKey: true });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSteer).not.toHaveBeenCalled();
  });

  it('sends normally with Enter when no run is active', async () => {
    const { input, onSend, onSteer } = composer(false);
    await typeAndPress(input, {});
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0][0]).toBe('Change the plan');
    expect(onSteer).not.toHaveBeenCalled();
  });
});
