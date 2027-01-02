import { describe, expect, it, mock } from 'bun:test';
import { ManagerTurnService } from './ManagerTurnService';
import { AgentThreadService } from './AgentThreadService';
import { SessionRuntimeRegistry } from './SessionRuntime';

function fixture() {
  const runtimes = new SessionRuntimeRegistry();
  const runtime = runtimes.get('chat');
  const managerControls = runtime.managerControls;
  managerControls.set('manager', { model: 'selected', provider: 'devin', fallbacks: [] });
  const emitWSMessage = mock();
  const resolveActiveRouting = mock(() => ({ provider: 'openai', model: 'automatic' }));
  const resolveProvider = mock((_model: string, provider: string) =>
    provider === 'openai' ? { name: provider, supportsFreshConversation: false } : undefined,
  );
  const beginManagerFallbackTurn = mock();
  const service = new ManagerTurnService({
    runtimes,
    managerIdentity: () => ({ id: 'manager' }),
    providers: { resolveProvider },
    host: {
      requireRunHandle: () => ({}),
      resolveSessionWorkingDirectory: async () => '.',
      ensureSessionAgentOverrides: async () => {},
      reprobeAdmissionCandidates: async () => undefined,
      getModelConfigurationError: (id: string) => `Unavailable ${id}`,
      resolveActiveRouting,
      emitWSMessage,
      beginManagerFallbackTurn,
    },
  } as never);
  return {
    runtime,
    service,
    resolveActiveRouting,
    resolveProvider,
    emitWSMessage,
    beginManagerFallbackTurn,
  };
}

describe('manager and worker route integrity', () => {
  it('does not admit Auto in place of an unavailable manager control', async () => {
    const { service, resolveActiveRouting, resolveProvider } = fixture();
    await expect(service.handleDirectly('chat', 'hello')).rejects.toThrow(
      'Unavailable devin:selected',
    );
    expect(resolveActiveRouting).not.toHaveBeenCalled();
    expect(resolveProvider.mock.calls).toEqual([['selected', 'devin']]);
  });

  it('announces an explicitly configured backup and never reuses a spent step', async () => {
    const { runtime, service, emitWSMessage } = fixture();
    runtime.managerControls.get('manager')!.fallbacks = [
      { model: 'openai:backup', reasoningLevel: 'high' },
      { model: 'openai:next' },
    ];
    const route = await service['resolveManagerProvider']('chat', 'auto', 'hello', '.');
    expect(route.routing).toEqual({ provider: 'openai', model: 'backup' });
    expect(route.reasoningLevel).toBe('high');
    expect(route.controlledSteps?.map((s) => s.model)).toEqual(['next']);
    expect(emitWSMessage).toHaveBeenCalledWith('chat', 'system.info', {
      message: expect.stringContaining('openai:backup'),
    });
  });

  it('an account pin disallows crossing into a manager backup', async () => {
    const { runtime, service, resolveProvider } = fixture();
    runtime.selectedAccountId = 'profile';
    runtime.managerControls.get('manager')!.fallbacks = [{ model: 'openai:backup' }];
    await expect(service.handleDirectly('chat', 'hello')).rejects.toThrow(
      'Unavailable devin:selected',
    );
    expect(resolveProvider.mock.calls).toEqual([['selected', 'devin']]);
  });

  it('an explicit picker pin clears previous hop state and bypasses the sticky chain', async () => {
    const { service, runtime, beginManagerFallbackTurn, resolveActiveRouting } = fixture();
    runtime.fallbackTurn = { activeIndex: 1 } as never;
    resolveActiveRouting.mockReturnValue({ provider: 'openai', model: 'explicit' });
    // The fixture rejects regeneration before any actual inference.
    await expect(
      service.handleDirectly(
        'chat',
        'hello',
        undefined,
        'openai:explicit',
        undefined,
        undefined,
        'act',
        undefined,
        undefined,
        undefined,
        undefined,
        false,
        'reject',
        {} as never,
      ),
    ).rejects.toThrow(/regenerat|fresh/i);
    expect(runtime.fallbackTurn).toBeUndefined();
    expect(beginManagerFallbackTurn).not.toHaveBeenCalled();
  });

  it('pinned worker follow-ups never consult the fallback chain', async () => {
    const agentFallbackChain = mock();
    const service = new AgentThreadService({ host: { agentFallbackChain } } as never);
    for (const followup of [{ model: 'devin:selected' }, { accountId: 'profile' }]) {
      expect(await service.resolveAgentFallback({ followup } as never, 0)).toBeUndefined();
    }
    expect(agentFallbackChain).not.toHaveBeenCalled();
  });
});
