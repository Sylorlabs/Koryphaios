import { beforeEach, describe, expect, it, vi } from 'vitest';

const feedIds = vi.hoisted(() => ({ value: 0 }));

vi.mock('./sessions.svelte', () => ({
  sessionStore: { activeSessionId: 'sess1' },
}));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('$lib/api.svelte', () => ({
  apiFetch: vi.fn(),
  parseJsonResponse: vi.fn(),
}));
vi.mock('./feed.svelte', () => ({
  feedStore: {
    resolveGlowClass: vi.fn(() => ''),
    nextFeedId: vi.fn((prefix: string) => `${prefix}-${++feedIds.value}`),
    visibleEntriesForSession: vi.fn((_sessionId: string, entries: unknown[]) => entries),
    loadFeedPersistence: vi.fn(async () => {}),
  },
  getGroupedEntries: vi.fn((entries: unknown[]) => entries),
}));
vi.mock('./run-state.svelte', () => ({
  runStateStore: {
    getAgentStatusForSession: vi.fn(() => 'idle'),
    isRunning: vi.fn(() => false),
    isWaiting: vi.fn(() => false),
  },
}));

import { apiFetch, parseJsonResponse } from '$lib/api.svelte';
import { agentStore } from './agents.svelte';

const liveContent = (
  sessionId: string,
  text: string,
  timestamp: number,
  threadEntryId?: string,
) => ({
  timestamp,
  type: 'content' as const,
  agentId: 'worker-1',
  agentName: 'Worker',
  glowClass: '',
  text,
  metadata: {
    sessionId,
    sequenceStart: timestamp,
    ...(threadEntryId ? { threadEntryId } : {}),
  },
});

function threadResponse(
  entries: Array<{
    id: string;
    role: 'manager' | 'user' | 'assistant';
    content: string;
    createdAt: number;
  }>,
) {
  vi.mocked(apiFetch).mockResolvedValue({ ok: true } as Response);
  vi.mocked(parseJsonResponse).mockResolvedValue({ ok: true, data: entries });
}

describe('agent thread durable merge', () => {
  beforeEach(() => {
    vi.mocked(apiFetch).mockReset();
    vi.mocked(parseJsonResponse).mockReset();
  });

  it('stamps a matching live answer instead of replacing the streamed transcript', async () => {
    const sessionId = 'thread-merge-live';
    agentStore.accumulateAgentThreadEntry(
      sessionId,
      'worker-1',
      liveContent(sessionId, 'Final ', 100, 'a1'),
    );
    agentStore.accumulateAgentThreadEntry(
      sessionId,
      'worker-1',
      liveContent(sessionId, 'answer.', 110, 'a1'),
    );
    agentStore.upsertAgentThreadEntry(sessionId, 'worker-1', {
      timestamp: 120,
      type: 'tool_result',
      agentId: 'worker-1',
      agentName: 'Worker',
      glowClass: '',
      text: 'tool output',
      metadata: { toolResult: { callId: 'tool-1', output: 'tool output' } },
    });
    threadResponse([
      { id: 'm1', role: 'manager', content: 'Do the work', createdAt: 90 },
      { id: 'a1', role: 'assistant', content: 'Final answer.', createdAt: 115 },
    ]);

    await agentStore.loadAgentThreadMessages(sessionId, 'worker-1');

    const entries = agentStore.getAgentThreadEntries(sessionId, 'worker-1');
    expect(entries.filter((entry) => entry.text === 'Final answer.')).toHaveLength(1);
    expect(entries.some((entry) => entry.type === 'tool_result')).toBe(true);
    expect(entries.find((entry) => entry.text === 'Final answer.')?.metadata).toMatchObject({
      threadEntryId: 'a1',
      sequenceStart: 100,
    });
    expect(entries[0]).toMatchObject({ text: 'Do the work', type: 'content' });
  });

  it('does not bind durable rows to uncorrelated live text', async () => {
    const sessionId = 'thread-merge-no-text-match';
    agentStore.accumulateAgentThreadEntry(
      sessionId,
      'worker-1',
      liveContent(sessionId, 'Final answer.', 110),
    );
    threadResponse([{ id: 'a1', role: 'assistant', content: 'Final answer.', createdAt: 115 }]);

    await agentStore.loadAgentThreadMessages(sessionId, 'worker-1');

    const entries = agentStore.getAgentThreadEntries(sessionId, 'worker-1');
    expect(entries.filter((entry) => entry.text === 'Final answer.')).toHaveLength(2);
  });

  it('ignores a replayed streamed row after its durable entry already arrived', async () => {
    const sessionId = 'thread-merge-replay-race';
    const durable = {
      id: 'a1',
      role: 'assistant' as const,
      content: 'Final answer.',
      createdAt: 115,
    };
    threadResponse([durable]);
    await agentStore.loadAgentThreadMessages(sessionId, 'worker-1');

    agentStore.accumulateAgentThreadEntry(
      sessionId,
      'worker-1',
      liveContent(sessionId, 'Final answer.', 110, 'a1'),
    );

    const entries = agentStore.getAgentThreadEntries(sessionId, 'worker-1');
    expect(entries).toHaveLength(1);
    expect(entries[0].text).toBe('Final answer.');
    expect(entries[0].metadata).toMatchObject({
      threadEntryId: 'a1',
      threadEntryDurable: true,
    });
  });
});

describe('agent thread list restore', () => {
  it('restores worker result and task summaries without replacing live state', async () => {
    vi.mocked(apiFetch).mockResolvedValue({ ok: true } as Response);
    vi.mocked(parseJsonResponse).mockResolvedValue({
      ok: true,
      data: [
        {
          agent: {
            id: 'worker-restored',
            name: 'Restored Worker',
            role: 'worker',
            domain: 'general',
            provider: 'openai',
            model: 'gpt-test',
            glowColor: 'var(--color-accent)',
          },
          status: 'done',
          task: 'Inspect the workspace',
          lastMessage: 'Restored answer',
        },
      ],
    });

    await agentStore.loadAgentThreads('sess1');

    expect(agentStore.getAgent('sess1', 'worker-restored')).toMatchObject({
      status: 'done',
      task: 'Inspect the workspace',
      content: 'Restored answer',
    });
  });
});

describe('agent thread list status snapshots', () => {
  it('does not regress a newer live status with a stale snapshot', async () => {
    agentStore.spawnAgent(
      'sess1',
      {
        id: 'worker-stale-snapshot',
        name: 'Stale Snapshot Worker',
        role: 'task',
        domain: 'general',
        provider: 'openai',
        model: 'gpt-test',
        glowColor: 'var(--color-accent)',
      },
      'Inspect the workspace',
      { startedAt: 1_000 },
    );
    agentStore.updateAgentStatus('sess1', 'worker-stale-snapshot', 'done', 2_000);

    vi.mocked(apiFetch).mockResolvedValue({ ok: true } as Response);
    vi.mocked(parseJsonResponse).mockResolvedValue({
      ok: true,
      data: [
        {
          agent: {
            id: 'worker-stale-snapshot',
            name: 'Stale Snapshot Worker',
            role: 'worker',
            domain: 'general',
            provider: 'openai',
            model: 'gpt-test',
            glowColor: 'var(--color-accent)',
          },
          status: 'thinking',
          updatedAt: 1_500,
        },
      ],
    });

    await agentStore.loadAgentThreads('sess1');

    expect(agentStore.getAgent('sess1', 'worker-stale-snapshot')?.status).toBe('done');
    expect(agentStore.getAgent('sess1', 'worker-stale-snapshot')?.updatedAt).toBe(2_000);
  });
});
