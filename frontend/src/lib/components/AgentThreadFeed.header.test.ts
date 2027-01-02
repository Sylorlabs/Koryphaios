import { render, screen } from '@testing-library/svelte';
import { describe, expect, it, vi } from 'vitest';
import type { AgentIdentity, AgentStatus } from '@koryphaios/shared';

const tool = vi.hoisted(() => ({
  current: undefined as undefined | { name: string; input?: Record<string, unknown> },
  queue: [] as Array<{
    id: string;
    sessionId: string;
    agentId: string;
    content: string;
    status: 'queued' | 'dispatching' | 'running';
    position: number;
    createdAt: number;
    updatedAt: number;
  }>,
}));
vi.mock('$lib/stores/agents.svelte', () => ({
  agentStore: {
    getSteeringSnapshot: () => ({ commands: tool.queue, paused: false }),
    loadAgentSteeringQueue: async () => {},
    getAgentCurrentTool: () => tool.current,
    applySessionFeedVisibility: vi.fn(),
    setAgentSteeringQueue: vi.fn(),
  },
}));
vi.mock('$lib/stores/websocket.svelte', () => ({
  wsStore: { isLoadingSession: false, providers: [] },
}));
vi.mock('$lib/stores/feed.svelte', () => ({ feedStore: { deleteEntry: vi.fn() } }));
vi.mock('$lib/stores/sessions.svelte', () => ({ sessionStore: { activeSessionId: 's' } }));
vi.mock('$lib/stores/toast.svelte', () => ({ toastStore: { error: vi.fn() } }));
vi.mock('$lib/api.svelte', () => ({ apiFetch: vi.fn(), parseJsonResponse: vi.fn() }));

import AgentThreadFeed from './AgentThreadFeed.svelte';

function agent(status: AgentStatus, extra: Record<string, unknown> = {}) {
  return {
    identity: {
      id: 'w',
      name: 'frontend',
      role: 'coder',
      provider: 'codex',
      model: 'gpt-5.6-sol',
      domain: 'ui',
      glowColor: '',
    } as AgentIdentity,
    status,
    sessionId: 's',
    ...extra,
  };
}

describe('AgentThreadFeed header and empty state', () => {
  it('says the status in words with the current tool, beside the glyph', () => {
    tool.current = { name: 'bash', input: { command: 'bun run test' } };
    render(AgentThreadFeed, {
      props: { agent: agent('tool_calling'), feed: [], onClose: vi.fn() },
    });
    expect(screen.getByTestId('agent-thread-status').textContent).toMatch(
      /Running tool\s*·\s*bash · bun run test/,
    );
    expect(screen.getByText('Codex CLI · gpt-5.6-sol · ui')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Stop worker/ })).toBeTruthy();
    tool.current = undefined;
  });

  it('shows the provider wait reason and keeps the worker stop control available', () => {
    render(AgentThreadFeed, {
      props: {
        agent: agent('waiting', { statusDetail: 'Waiting for an Omnirush seat' }),
        feed: [],
        onClose: vi.fn(),
      },
    });
    expect(screen.getByTestId('agent-thread-status').textContent).toContain(
      'Waiting for an Omnirush seat',
    );
    expect(screen.getByTestId('agent-thread-empty').textContent).toContain(
      'frontend is waiting for the provider.',
    );
    expect(screen.getByRole('button', { name: /Stop worker/ })).toBeTruthy();
  });

  it('shows a frozen duration and a Close control once finished', () => {
    render(AgentThreadFeed, {
      props: {
        agent: agent('done', { startedAt: 0, endedAt: 65_000 }),
        feed: [],
        onClose: vi.fn(),
      },
    });
    expect(screen.getByTestId('agent-thread-status').textContent).toMatch(/Done\s*·\s*1m 05s/);
    expect(screen.getByRole('button', { name: /Close worker/ })).toBeTruthy();
  });

  it('shows only still-waiting messages in the steering cue, never one already running', () => {
    const base = {
      sessionId: 's',
      agentId: 'w',
      position: 1,
      createdAt: 1_000,
      updatedAt: 1_000,
    };
    tool.queue = [{ ...base, id: 'cmd-run', content: 'Already sent', status: 'running' }];
    render(AgentThreadFeed, { props: { agent: agent('thinking'), feed: [] } });
    expect(screen.queryByRole('region', { name: 'Queued messages' })).toBeNull();
    tool.queue = [{ ...base, id: 'cmd-wait', content: 'Still waiting', status: 'queued' }];
    render(AgentThreadFeed, { props: { agent: agent('thinking'), feed: [] } });
    expect(screen.getByRole('region', { name: 'Queued messages' })).toBeTruthy();
    expect(screen.getByText('Still waiting')).toBeTruthy();
    tool.queue = [];
  });

  it('uses a one-line empty state that offers the next step, not a hero card', () => {
    render(AgentThreadFeed, { props: { agent: agent('error'), feed: [] } });
    const empty = screen.getByTestId('agent-thread-empty');
    expect(empty.tagName).toBe('P');
    expect(empty.textContent).toMatch(/stopped with an error before writing anything/);
  });
});
