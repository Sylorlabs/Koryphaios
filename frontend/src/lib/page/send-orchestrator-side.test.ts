import { beforeEach, describe, expect, it, vi } from 'vitest';

const fakes = vi.hoisted(() => ({
  sendMessage: vi.fn().mockResolvedValue(true),
  sendAgentMessage: vi.fn().mockResolvedValue(true),
  saved: vi.fn(),
}));

vi.mock('$lib/stores/sessions.svelte', () => ({
  sessionStore: { activeSessionId: 'parent' },
}));
vi.mock('$lib/stores/project.svelte', () => ({ projectStore: { currentPath: '/project' } }));
vi.mock('$lib/stores/websocket.svelte', () => ({
  wsStore: {
    providers: [{ name: 'openai' }],
    sendMessage: fakes.sendMessage,
    sendAgentMessage: fakes.sendAgentMessage,
  },
}));
vi.mock('$lib/stores/toast.svelte', () => ({ toastStore: { error: vi.fn() } }));
vi.mock('$lib/stores/devices.svelte', () => ({ deviceStore: {} }));
vi.mock('$lib/stores/composer-session-state', () => ({ loadComposerSessionState: fakes.saved }));
vi.mock('$lib/demo.svelte', () => ({
  isDemoMode: false,
  isPublicPreview: false,
  isFullDemo: false,
}));
vi.mock('$lib/utils/model-config', () => ({
  parseProviderModelSelection: () => ({ provider: 'openai' }),
  resolveComposerAccount: () => ({ accountId: 'fixture-account' }),
  loadStoredAccounts: () => ({}),
  getModelConfigurationWarning: () => undefined,
}));

import { createSendOrchestrator } from './send-orchestrator.svelte';

describe('side chat send target', () => {
  beforeEach(() => vi.clearAllMocks());
  it('uses child saved configuration instead of parent active composer', async () => {
    fakes.saved.mockReturnValue({
      model: 'openai:child',
      reasoningLevel: 'high',
      speedTier: 'priority',
      modelParameters: { temperature: 0.2 },
    });
    const parentModel = vi.fn(() => 'openai:parent');
    const parentReasoning = vi.fn(() => 'low');
    const orchestrator = createSendOrchestrator({
      selectedAgentId: () => 'parent-agent',
      openSettings: vi.fn(),
      activeComposerModel: parentModel,
      activeComposerReasoning: parentReasoning,
    });
    expect(await orchestrator.sendSideChat('child', 'go', vi.fn())).toBe(true);
    expect(fakes.saved).toHaveBeenCalledWith('child');
    expect(parentModel).not.toHaveBeenCalled();
    expect(parentReasoning).not.toHaveBeenCalled();
    expect(fakes.sendAgentMessage).not.toHaveBeenCalled();
    expect(fakes.sendMessage).toHaveBeenCalledWith(
      'child',
      'go',
      'openai:child',
      'high',
      undefined,
      'priority',
      undefined,
      { temperature: 0.2 },
      undefined,
      { action: 'send', expectedRunId: undefined },
      'fixture-account',
    );
  });

  it('keeps an explicit child queue/send target isolated from selected parent worker', async () => {
    const orchestrator = createSendOrchestrator({
      selectedAgentId: () => 'parent-agent',
      openSettings: vi.fn(),
      activeComposerModel: () => 'openai:parent',
      activeComposerReasoning: () => 'low',
    });
    expect(
      await orchestrator.send(
        'follow up',
        'openai:child',
        'high',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { sessionId: 'child', action: 'queue', expectedRunId: 'child-run' },
      ),
    ).toBe(true);
    expect(fakes.sendAgentMessage).not.toHaveBeenCalled();
    expect(fakes.sendMessage).toHaveBeenCalledWith(
      'child',
      'follow up',
      'openai:child',
      'high',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { action: 'queue', expectedRunId: 'child-run' },
      'fixture-account',
    );
  });
});
