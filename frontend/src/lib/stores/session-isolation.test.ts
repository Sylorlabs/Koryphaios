import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/svelte';
import type { AgentIdentity, WSMessage } from '@koryphaios/shared';

// Invariant 4: no chat's events, agent state or reasoning clocks may leak into
// another chat, and a session-scoped event without its identity changes nothing.

const state = vi.hoisted(() => ({ activeSessionId: '' }));
const run = vi.hoisted(() => ({ applyEvent: vi.fn(() => true) }));
const sessions = vi.hoisted(() => ({
  handleSessionUpdate: vi.fn(),
  fetchMessages: vi.fn(async () => []),
}));

vi.mock('./sessions.svelte', () => ({
  sessionStore: {
    get activeSessionId() {
      return state.activeSessionId;
    },
    getMessageDisplayBoundary: () => undefined,
    handleSessionUpdate: sessions.handleSessionUpdate,
    fetchMessages: sessions.fetchMessages,
  },
}));
vi.mock('./auth.svelte', () => ({
  authStore: { ensureSession: async () => true, token: 'test-token' },
}));
vi.mock('$lib/utils/api-url', () => ({
  apiUrl: (path: string) => path,
  getWsUrl: () => 'ws://localhost/ws',
}));
vi.mock('$lib/api.svelte', () => ({ apiFetch: vi.fn(), parseJsonResponse: vi.fn() }));
vi.mock('./run-state.svelte', () => ({
  runStateStore: {
    applyEvent: run.applyEvent,
    getAgentStatusForSession: () => 'idle',
    isRunning: () => false,
    isWaiting: () => false,
    isBusy: () => false,
    states: new Map(),
  },
}));
vi.mock('./providers.svelte', () => ({ providersStore: {}, loadProvidersFromApi: vi.fn() }));
vi.mock('./notes.svelte', () => ({ notesStore: {} }));
vi.mock('./goals.svelte', () => ({ goalStore: {} }));
vi.mock('./checklists.svelte', () => ({ checklistStore: {} }));

import { wsStore } from './websocket.svelte';
import { feedStore } from './feed.svelte';
import { agentStore } from './agents.svelte';
import { pendingResumeStore } from './pending-resume.svelte';

const A = 'iso-session-a';
const B = 'iso-session-b';
const MANAGER = 'kory-manager';

class TestWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  readyState = 0;
  onmessage: ((event: MessageEvent) => void) | null = null;
  close = vi.fn();
  send = vi.fn();
}

/** Deliver one realtime event. A missing sessionId is serialised as absent. */
function receive(
  type: WSMessage['type'],
  payload: unknown,
  sequence: number,
  sessionId: string | undefined,
) {
  wsStore.connection!.onmessage!(
    new MessageEvent('message', {
      data: JSON.stringify({
        type,
        payload,
        ...(sessionId ? { sessionId } : {}),
        timestamp: sequence * 100,
        epoch: 1,
        sequence,
      }),
    }),
  );
}

/** A live, unsequenced event (lifecycle notices are not part of the ordered
 *  transcript log, so they pass the ingress immediately). */
function receiveLive(type: WSMessage['type'], payload: unknown, sessionId: string | undefined) {
  wsStore.connection!.onmessage!(
    new MessageEvent('message', {
      data: JSON.stringify({ type, payload, ...(sessionId ? { sessionId } : {}), timestamp: 1 }),
    }),
  );
}

function feedTexts(): string[] {
  return feedStore.feed.map((entry) => entry.text);
}

describe('session identity is required, never defaulted', () => {
  beforeEach(async () => {
    run.applyEvent.mockClear();
    state.activeSessionId = A;
    feedStore.activateSessionFeed(A);
    vi.stubGlobal('WebSocket', TestWebSocket);
    wsStore.connect();
    await waitFor(() => expect(wsStore.connection).toBeTruthy());
  });

  afterEach(() => {
    wsStore.disconnect();
    vi.unstubAllGlobals();
  });

  it('a stream.delta with no sessionId changes no feed, agent or run state', () => {
    const before = feedStore.feed.length;

    receive('stream.delta', { agentId: MANAGER, content: 'orphan text' }, 1, undefined);
    receive('stream.thinking', { agentId: MANAGER, thinking: 'orphan thought' }, 2, undefined);
    receive('agent.status', { agentId: MANAGER, status: 'streaming' }, 3, undefined);

    expect(run.applyEvent).not.toHaveBeenCalled();
    expect(feedStore.feed).toHaveLength(before);
    expect(feedTexts()).not.toContain('orphan text');
    expect(agentStore.getAgent(A, MANAGER)?.content ?? '').toBe('');
    expect(agentStore.getAgent(A, MANAGER)?.thinking ?? '').toBe('');
    expect(agentStore.getAgent(A, MANAGER)?.status ?? 'idle').toBe('idle');
    expect(agentStore.agents.size).toBe(0);
  });

  it('two sessions streaming kory-manager keep separate agent state and rows', () => {
    receive('stream.delta', { agentId: MANAGER, content: 'alpha reply' }, 1, A);
    receive('stream.thinking', { agentId: MANAGER, thinking: 'alpha thinking' }, 2, A);
    receive('stream.delta', { agentId: MANAGER, content: 'beta reply' }, 1, B);
    receive('stream.thinking', { agentId: MANAGER, thinking: 'beta thinking' }, 2, B);

    expect(agentStore.getAgent(A, MANAGER)).toMatchObject({
      sessionId: A,
      content: 'alpha reply',
      thinking: 'alpha thinking',
    });
    expect(agentStore.getAgent(B, MANAGER)).toMatchObject({
      sessionId: B,
      content: 'beta reply',
      thinking: 'beta thinking',
    });

    // Background traffic for B never alters the visible chat's rows.
    expect(feedTexts()).toContain('alpha reply');
    expect(feedTexts()).not.toContain('beta reply');

    // B's streamed rows are kept in B's own thread lane, which is what its
    // agent drilldown shows. The visible transcript of A never receives them.
    const bThread = agentStore.getAgentThreadEntries(B, MANAGER).map((row) => row.text);
    expect(bThread).toContain('beta reply');
    expect(bThread).not.toContain('alpha reply');
    expect(agentStore.getAgentThreadEntries(A, MANAGER).map((row) => row.text)).not.toContain(
      'beta reply',
    );

    // Displaying B shows B's record, and A's content is not visible in it.
    feedStore.activateSessionFeed(B);
    state.activeSessionId = B;
    expect(feedTexts()).not.toContain('alpha reply');
    expect(agentStore.getAgent(B, MANAGER)?.content).toBe('beta reply');
  });

  it('thinking start times for the same agentId in two sessions are independent', () => {
    expect(feedStore.beginThinking(A, MANAGER, 1_000)).toBe(1_000);
    expect(feedStore.beginThinking(B, MANAGER, 5_000)).toBe(5_000);

    expect(feedStore.getThinkingStart(A, MANAGER, 9_999)).toBe(1_000);
    expect(feedStore.getThinkingStart(B, MANAGER, 9_999)).toBe(5_000);
  });

  it('a duplicate event is ignored identically for the displayed and a background session', () => {
    const row = (sessionId: string) => ({
      timestamp: 700,
      type: 'system' as const,
      agentId: 'system',
      agentName: '',
      glowClass: '',
      text: 'session notice',
      metadata: { sessionId, eventEpoch: 1, sequenceStart: 7, sequenceEnd: 7 },
    });

    // Displayed session: the replay is dropped.
    feedStore.addFeedEntryForSession(A, row(A));
    feedStore.addFeedEntryForSession(A, row(A));
    expect(feedTexts().filter((t) => t === 'session notice')).toHaveLength(1);

    // Background session: the same replay is dropped in its cached lane too.
    feedStore.addFeedEntryForSession(B, row(B));
    feedStore.addFeedEntryForSession(B, row(B));
    feedStore.activateSessionFeed(B);
    state.activeSessionId = B;
    expect(feedTexts().filter((t) => t === 'session notice')).toHaveLength(1);
  });

  // Fork lineage and pending resume are session-bound: identity decides the chat.
  const pending = (id: string) => ({
    pendingResume: {
      id,
      reason: 'usage_limit',
      provider: 'anthropic',
      model: null,
      resumeAt: 50_000,
      attempt: 0,
      maxAttempts: 3,
      state: 'scheduled',
      message: 'limit',
    },
  });

  it('a session.pending_resume with no sessionId changes no chat', () => {
    pendingResumeStore.reset();
    receiveLive('session.pending_resume', pending('orphan'), undefined);
    expect(pendingResumeStore.get(A)).toBeNull();
    expect(pendingResumeStore.get(B)).toBeNull();
  });

  it('a background chat’s pending resume stays in that chat', () => {
    pendingResumeStore.reset();
    receiveLive('session.pending_resume', pending('pr-b'), B);
    expect(pendingResumeStore.get(B)?.id).toBe('pr-b');
    expect(pendingResumeStore.get(A)).toBeNull();

    // Clearing A's (absent) record never touches B's.
    receiveLive('session.pending_resume', { pendingResume: null, clearedReason: 'cancelled' }, A);
    expect(pendingResumeStore.get(B)?.id).toBe('pr-b');
  });

  it('a session.merged reloads only the displayed source chat', async () => {
    sessions.fetchMessages.mockClear();
    receiveLive(
      'session.merged',
      {
        sourceSessionId: B,
        forkSessionId: 'fork-b',
        mode: 'summary',
        messageId: 'forkmerge-fork-b',
      },
      B,
    );
    expect(sessions.fetchMessages).not.toHaveBeenCalled();

    receiveLive(
      'session.merged',
      {
        sourceSessionId: A,
        forkSessionId: 'fork-a',
        mode: 'messages',
        messageId: 'forkmerge-fork-a',
      },
      A,
    );
    await waitFor(() => expect(sessions.fetchMessages).toHaveBeenCalledWith(A));
    expect(sessions.fetchMessages).not.toHaveBeenCalledWith(B);
  });

  it('a session.merged whose payload names another source is ignored', () => {
    sessions.fetchMessages.mockClear();
    receiveLive(
      'session.merged',
      { sourceSessionId: B, forkSessionId: 'fork-b', mode: 'summary', messageId: 'x' },
      A,
    );
    expect(sessions.fetchMessages).not.toHaveBeenCalled();
  });

  it('a session.forked adds the fork only when it really forked from that chat', () => {
    sessions.handleSessionUpdate.mockClear();
    const fork = { id: 'fork-a', title: 'Fork', forkedFromSessionId: A };
    receiveLive(
      'session.forked',
      { sourceSessionId: A, forkMessageId: 'm', copiedMessageCount: 2, session: fork },
      A,
    );
    expect(sessions.handleSessionUpdate).toHaveBeenCalledWith(fork);

    sessions.handleSessionUpdate.mockClear();
    receiveLive(
      'session.forked',
      { sourceSessionId: B, forkMessageId: 'm', copiedMessageCount: 2, session: fork },
      B,
    );
    receiveLive('session.forked', { sourceSessionId: A, session: fork }, undefined);
    expect(sessions.handleSessionUpdate).not.toHaveBeenCalled();
  });

  it('scopes worker wait detail to its chat and clears it when work resumes', () => {
    const workerChat = 'iso-worker-wait';
    const worker: AgentIdentity = {
      id: 'waiting-worker',
      name: 'Worker',
      role: 'coder',
      provider: 'openai',
      model: 'test-model',
      domain: 'general',
      glowColor: '',
    };
    agentStore.spawnAgent(A, worker, 'task');
    agentStore.spawnAgent(workerChat, worker, 'task');
    const waiting = {
      agentId: worker.id,
      status: 'waiting',
      detail: 'Waiting for a provider slot',
    };

    receive('agent.status', waiting, 1, workerChat);
    expect(agentStore.getAgent(workerChat, worker.id)).toMatchObject({
      status: 'waiting',
      statusDetail: waiting.detail,
    });
    expect(agentStore.getAgent(A, worker.id)?.statusDetail).toBeUndefined();

    receive('stream.thinking', { agentId: worker.id, thinking: 'Working again' }, 2, workerChat);
    expect(agentStore.getAgent(workerChat, worker.id)?.status).toBe('thinking');
    expect(agentStore.getAgent(workerChat, worker.id)?.statusDetail).toBeUndefined();

    receive('agent.status', waiting, 3, workerChat);
    receive('agent.status', { agentId: worker.id, status: 'streaming' }, 4, workerChat);
    expect(agentStore.getAgent(workerChat, worker.id)?.status).toBe('streaming');
    expect(agentStore.getAgent(workerChat, worker.id)?.statusDetail).toBeUndefined();
  });
});
