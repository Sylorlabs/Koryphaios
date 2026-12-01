// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SkillInvocationCatalogEntry } from '$lib/stores/skill-invocations.svelte';

const { skillCatalog, loadSkillInvocations } = vi.hoisted(() => ({
  skillCatalog: {
    skills: [] as SkillInvocationCatalogEntry[],
    loading: false,
    loaded: true,
    error: null as string | null,
  },
  loadSkillInvocations: vi.fn(async () => {}),
}));

vi.mock('$lib/api.svelte', () => ({ apiFetch: vi.fn(async () => new Response('{}')) }));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('./icons/ProviderIcon.svelte', async () => ({
  default: (await import('lucide-svelte/icons/circle')).default,
}));
vi.mock('$lib/stores/skill-invocations.svelte', () => ({
  skillInvocationStore: {
    get skills() {
      return skillCatalog.skills;
    },
    get loading() {
      return skillCatalog.loading;
    },
    get loaded() {
      return skillCatalog.loaded;
    },
    get error() {
      return skillCatalog.error;
    },
    load: loadSkillInvocations,
  },
}));
vi.mock('$lib/stores/websocket.svelte', () => ({
  wsStore: {
    get providers() {
      return [
        {
          name: 'devin',
          enabled: true,
          authenticated: true,
          models: ['claude-opus-5-5'],
          allAvailableModels: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }],
        },
      ];
    },
    feed: [],
    setYoloMode: vi.fn(),
    contextUsage: null,
  },
}));
vi.mock('$lib/stores/sessions.svelte', () => ({
  sessionStore: { activeSessionId: null, sessions: [] },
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

function skill(overrides: Partial<SkillInvocationCatalogEntry>): SkillInvocationCatalogEntry {
  return {
    name: 'test-skill',
    description: 'Test skill description.',
    source: 'personal',
    invocationMode: 'model-invoked',
    activation: [],
    bundled: false,
    collision: false,
    ...overrides,
  };
}

const planMode = skill({
  name: 'plan-mode',
  description: 'Plan carefully before editing.',
  invocationMode: 'user-invoked',
  activation: ['plan mode'],
  bundled: true,
});
const verificationPlan = skill({
  name: 'test-plan',
  description: 'Plan trial evidence.',
  source: 'project',
  activation: ['orchestrate verification'],
});

const slashCommands = [
  { command: 'new', label: 'New chat', description: 'Start a new chat' },
  { command: 'settings', label: 'Settings', description: 'Open settings' },
];

function composer(props: Record<string, unknown> = {}) {
  const onSend = vi.fn(() => true);
  const onExecuteCommand = vi.fn(async () => true);
  const result = render(CommandInput, {
    onSend,
    onExecuteCommand,
    selectedModel: 'devin:claude-opus-5-5',
    disableModelPreviewRequests: true,
    draftKey: `skill-picker-test-${Math.random()}`,
    slashCommands,
    ...props,
  });
  return { ...result, onSend, onExecuteCommand };
}

function composerInput(): HTMLTextAreaElement {
  return screen.getByTestId('composer-input') as HTMLTextAreaElement;
}

describe('composer skill picker', () => {
  beforeEach(() => {
    localStorage.clear();
    skillCatalog.skills = [planMode, verificationPlan];
    skillCatalog.loading = false;
    skillCatalog.loaded = true;
    skillCatalog.error = null;
    loadSkillInvocations.mockClear();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
  });

  it('shows invocable skills alongside slash commands with invocation badges', async () => {
    composer();
    const input = composerInput();
    await fireEvent.input(input, { target: { value: '/' } });

    expect(await screen.findByText('Commands & skills')).toBeTruthy();
    expect(screen.getByText('/new')).toBeTruthy();
    expect(screen.getByText('/skill plan-mode')).toBeTruthy();
    expect(screen.getByText('/skill test-plan')).toBeTruthy();
    expect(screen.getByText('manual')).toBeTruthy();
    expect(screen.getByText('automatic')).toBeTruthy();
    expect(screen.getByText('built-in')).toBeTruthy();
    expect(screen.getByText('project')).toBeTruthy();
  });

  it('matches activation terms and treats exactly /skill as a skill browse prefix', async () => {
    composer();
    const input = composerInput();
    await fireEvent.input(input, { target: { value: '/orchestrate' } });
    expect(await screen.findByText('/skill test-plan')).toBeTruthy();

    await fireEvent.input(input, { target: { value: '/skill' } });
    expect(await screen.findByText('/skill plan-mode')).toBeTruthy();
    expect(screen.getByText('/skill test-plan')).toBeTruthy();
  });

  it('inserts a skill pin at the start of the draft without executing or clearing it', async () => {
    const { onExecuteCommand } = composer({ value: 'document the migration' });
    const input = composerInput();
    await fireEvent.input(input, { target: { value: 'document the migration /pla' } });

    await fireEvent.click(await screen.findByText('/skill plan-mode'));

    await waitFor(() => {
      expect(input.value).toBe('/skill plan-mode document the migration');
    });
    expect(onExecuteCommand).not.toHaveBeenCalled();
    expect(input.selectionStart).toBe('/skill plan-mode '.length);
    expect(input.selectionEnd).toBe('/skill plan-mode '.length);
  });

  it('removes an inline trigger without leaving doubled separators in the preserved draft', async () => {
    composer();
    const input = composerInput();
    await fireEvent.input(input, { target: { value: 'write tests /pla' } });

    await fireEvent.click(await screen.findByText('/skill plan-mode'));

    await waitFor(() => {
      expect(input.value).toBe('/skill plan-mode write tests');
    });
  });

  it('keeps command selection execute-and-clear behavior unchanged', async () => {
    const { onExecuteCommand } = composer();
    const input = composerInput();
    await fireEvent.input(input, { target: { value: '/new' } });

    await fireEvent.click(await screen.findByText('/new'));

    expect(onExecuteCommand).toHaveBeenCalledWith('/new');
    await waitFor(() => expect(input.value).toBe(''));
  });

  it('refreshes the invocation catalog when a slash picker session opens', async () => {
    composer();
    await waitFor(() => expect(loadSkillInvocations).toHaveBeenCalled());
    loadSkillInvocations.mockClear();

    const input = composerInput();
    await fireEvent.input(input, { target: { value: '/' } });
    await fireEvent.input(input, { target: { value: '/p' } });
    await fireEvent.input(input, { target: { value: '/pl' } });

    await waitFor(() => expect(loadSkillInvocations).toHaveBeenCalledTimes(1));
  });
});
