import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render } from '@testing-library/svelte';
import Harness from './__fixtures__/AgentRailHarness.svelte';

const cancelAgent = vi.hoisted(() => vi.fn(async (_sessionId: string, _agentId: string) => {}));
vi.mock('$lib/stores/sessions.svelte', () => ({
  sessionStore: { activeSessionId: 's1' },
}));
vi.mock('$lib/stores/websocket.svelte', () => ({
  wsStore: {
    agents: new Map(),
    cancelAgent,
    get agentThreadVersion() {
      return 0;
    },
    getAgentThreadFeed: () => [],
    loadAgentThreadMessages: vi.fn(),
  },
}));
const agentRecords = vi.hoisted(() => new Map<string, unknown>());
vi.mock('$lib/stores/agents.svelte', () => ({
  agentStore: {
    getAgent: (sessionId: string, agentId: string) => agentRecords.get(`${sessionId}::${agentId}`),
    getSessionAgents: (sessionId: string) =>
      [...agentRecords.values()].filter(
        (a) => (a as { sessionId: string }).sessionId === sessionId,
      ),
    closeAgentCard: vi.fn(),
    reopenAgentCard: vi.fn(),
  },
}));
vi.mock('$lib/stores/run-state-core', () => ({
  ACTIVE_AGENT_STATUSES: new Set(['thinking', 'streaming', 'tool_calling']),
  TERMINAL_AGENT_STATUSES: new Set(['done', 'idle', 'error']),
}));

import { agentStore } from '$lib/stores/agents.svelte';
import type { AgentRailState } from './useAgentRail.svelte';

/**
 * useAgentRail declares $effect, which Svelte only permits inside a component
 * tree. The close path itself is plain state plus one awaited request, so a
 * throwaway host component is enough to get a real, effect-scoped rail.
 */
function makeRail(): AgentRailState {
  let rail!: AgentRailState;
  render(Harness, { props: { onReady: (r) => (rail = r) } });
  return rail;
}

function seedAgent(id: string, status: string, name = 'Backend') {
  agentRecords.set(`s1::${id}`, {
    identity: {
      id,
      name,
      role: 'worker',
      domain: 'backend',
      provider: 'openai',
      model: 'gpt',
    },
    status,
    content: '',
    thinking: '',
    toolCalls: [],
    task: '',
    tokensUsed: 0,
    contextMax: 0,
    contextKnown: false,
    sessionId: 's1',
  });
}

describe('agent rail close', () => {
  beforeEach(() => {
    cancelAgent.mockReset();
    agentRecords.clear();
    (agentStore.closeAgentCard as ReturnType<typeof vi.fn>).mockReset();
  });
  // @testing-library/svelte unmounts after each test, which tears down the
  // effect tree the rail's $effect blocks live in.
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('hides a running worker without cancelling its turn', async () => {
    seedAgent('w1', 'thinking');
    const rail = makeRail();

    await rail.closeAgent('w1');

    expect(cancelAgent).not.toHaveBeenCalled();
    expect(agentStore.closeAgentCard).toHaveBeenCalledWith('s1', 'w1');
  });

  it('skips the network entirely for an already-finished worker', async () => {
    seedAgent('w2', 'done');
    const rail = makeRail();

    await rail.closeAgent('w2');

    expect(cancelAgent).not.toHaveBeenCalled();
    expect(agentStore.closeAgentCard).toHaveBeenCalledWith('s1', 'w2');
  });

  it('hides a running tab even when cancellation transport would fail', async () => {
    cancelAgent.mockRejectedValue(new Error('network down'));
    seedAgent('w3', 'streaming', 'Frontend');
    const rail = makeRail();

    await rail.closeAgent('w3');

    expect(cancelAgent).not.toHaveBeenCalled();
    expect(agentStore.closeAgentCard).toHaveBeenCalledWith('s1', 'w3');
    rail.selectAgent('w3');
    expect(agentStore.reopenAgentCard).toHaveBeenCalledWith('s1', 'w3');
  });

  it('returns to the manager feed when the open transcript is closed', async () => {
    seedAgent('w5', 'thinking');
    const rail = makeRail();

    rail.selectAgent('w5');
    expect(rail.selectedAgentId).toBe('w5');

    await rail.closeAgent('w5');

    expect(rail.selectedAgentId).toBe('');
  });

  it('keeps an explicitly reopened idle tab attached across selection and detaches without cancelling', async () => {
    seedAgent('idle', 'idle');
    const rail = makeRail();
    rail.selectAgent('idle');
    rail.clearSelection();
    expect(rail.attachedAgentIds.has('idle')).toBe(true);
    await rail.closeAgent('idle');
    expect(rail.attachedAgentIds.has('idle')).toBe(false);
    expect(cancelAgent).not.toHaveBeenCalled();
  });

  it('stops only a real agent belonging to this chat', async () => {
    seedAgent('w1', 'thinking');
    const rail = makeRail();
    cancelAgent.mockResolvedValueOnce(undefined);
    await rail.stopAgent('w1');
    expect(cancelAgent).toHaveBeenCalledWith('s1', 'w1');
    await expect(rail.stopAgent('missing')).rejects.toThrow('does not belong');
    expect(cancelAgent).toHaveBeenCalledTimes(1);
  });

  it('ignores a close for an agent that is not in the rail', async () => {
    const rail = makeRail();

    await rail.closeAgent('ghost');

    expect(cancelAgent).not.toHaveBeenCalled();
    expect(agentStore.closeAgentCard).not.toHaveBeenCalled();
  });
});
