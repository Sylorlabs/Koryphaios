// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { render } from '@testing-library/svelte';
import Harness from './__fixtures__/AgentRailHarness.svelte';
import { OPEN_AGENT_THREAD_EVENT } from '$lib/utils/agent-thread-navigation';
import type { AgentRailState } from './useAgentRail.svelte';

const fixture = vi.hoisted(() => ({
  load: vi.fn(),
  cancel: vi.fn(async () => {}),
  close: vi.fn(),
  reopen: vi.fn(),
  record: {
    identity: { id: 'example-worker', name: 'Example worker', provider: 'openai', model: 'example', role: 'worker' },
    status: 'thinking', sessionId: 'pv-chart', content: '', thinking: '', toolCalls: [],
    task: '', tokensUsed: 0, contextMax: 0,
  },
}));
vi.mock('$lib/demo-flags', () => ({ isPublicPreview: true }));
vi.mock('$lib/stores/sessions.svelte', () => ({
  sessionStore: { activeSessionId: 'pv-chart' },
}));
vi.mock('$lib/stores/websocket.svelte', () => ({
  wsStore: {
    agents: new Map(), cancelAgent: fixture.cancel, agentThreadVersion: 0,
    getAgentThreadFeed: () => [], loadAgentThreadMessages: fixture.load,
  },
}));
vi.mock('$lib/stores/agents.svelte', () => ({
  agentStore: {
    getAgent: () => fixture.record, getSessionAgents: () => [fixture.record],
    closeAgentCard: fixture.close, reopenAgentCard: fixture.reopen,
  },
}));
vi.mock('$lib/stores/run-state-core', () => ({
  ACTIVE_AGENT_STATUSES: new Set(['thinking']),
  TERMINAL_AGENT_STATUSES: new Set(['done', 'idle', 'error']),
}));

it('refuses even a present synthetic worker through direct or navigation-event paths', async () => {
  let rail!: AgentRailState;
  render(Harness, { props: { onReady: (value) => (rail = value) } });
  expect(rail.activityAgents?.map((agent) => agent.identity.id)).toContain('example-worker');

  rail.selectAgent('example-worker');
  rail.selectedAgentId = 'example-worker';
  window.dispatchEvent(new CustomEvent(OPEN_AGENT_THREAD_EVENT, {
    detail: { sessionId: 'pv-chart', agentId: 'example-worker' },
  }));
  expect(rail.selectedAgentId).toBe('');
  await rail.closeAgent('example-worker');
  await rail.closeAllAgents();
  await expect(rail.stopAgent('example-worker')).rejects.toThrow('available in the desktop app');

  expect(fixture.load).not.toHaveBeenCalled();
  expect(fixture.cancel).not.toHaveBeenCalled();
  expect(fixture.close).not.toHaveBeenCalled();
  expect(fixture.reopen).not.toHaveBeenCalled();
});
