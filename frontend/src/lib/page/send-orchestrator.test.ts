import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ACCOUNT_STORAGE_KEY } from '$lib/utils/model-config';
import { createSendOrchestrator } from './send-orchestrator.svelte';

const { wsStore, error } = vi.hoisted(() => ({
  wsStore: {
    sendMessage: vi.fn(async () => true),
    sendAgentMessage: vi.fn(async () => true),
    providers: [
      {
        name: 'devin',
        enabled: true,
        authenticated: true,
        models: ['flash'],
        activeAccountId: 'b',
        accounts: [{ id: 'a' }, { id: 'b' }],
      },
    ],
  },
  error: vi.fn(),
}));
vi.mock('$lib/stores/websocket.svelte', () => ({ wsStore }));
vi.mock('$lib/stores/toast.svelte', () => ({ toastStore: { error } }));
vi.mock('$lib/stores/sessions.svelte', () => ({ sessionStore: { activeSessionId: 'session' } }));
vi.mock('$lib/stores/project.svelte', () => ({ projectStore: {} }));
vi.mock('$lib/stores/devices.svelte', () => ({ deviceStore: {} }));
vi.mock('$lib/demo.svelte', () => ({
  isDemoMode: false,
  isPublicPreview: false,
  isFullDemo: false,
}));

function create(agentId = '') {
  return createSendOrchestrator({
    selectedAgentId: () => agentId,
    openSettings: vi.fn(),
    activeComposerModel: () => 'devin:flash',
    activeComposerReasoning: () => '',
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
});

describe('composer account admission', () => {
  it.each(['', 'worker'])('rejects an account mismatch before sending to "%s"', async (agent) => {
    localStorage.setItem(ACCOUNT_STORAGE_KEY, JSON.stringify({ devin: 'a' }));
    expect(await create(agent).send('hello', 'devin:flash')).toBe(false);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('account again'));
    expect(wsStore.sendMessage).not.toHaveBeenCalled();
    expect(wsStore.sendAgentMessage).not.toHaveBeenCalled();
  });
  it('keeps a removed pin until the user explicitly selects a replacement', async () => {
    localStorage.setItem(ACCOUNT_STORAGE_KEY, JSON.stringify({ devin: 'removed' }));
    expect(await create().sendSideChat('session', 'hello', vi.fn())).toBe(false);
    expect(wsStore.sendMessage).not.toHaveBeenCalled();
    localStorage.setItem(ACCOUNT_STORAGE_KEY, JSON.stringify({ devin: 'b' }));
    expect(await create().sendSideChat('session', 'hello', vi.fn())).toBe(true);
    expect(wsStore.sendMessage.mock.calls[0].at(-1)).toBe('b');
    expect(await create('worker').send('hello', 'devin:flash')).toBe(true);
    expect(wsStore.sendAgentMessage.mock.calls[0].at(-1)).toMatchObject({ accountId: 'b' });
  });
});
