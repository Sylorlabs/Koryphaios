import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/svelte';
import type { WSMessage } from '@koryphaios/shared';

const state = vi.hoisted(() => ({ activeSessionId: '' }));
vi.mock('./sessions.svelte', () => ({
  sessionStore: {
    get activeSessionId() {
      return state.activeSessionId;
    },
    getMessageDisplayBoundary: () => undefined,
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
    applyEvent: () => true,
    getAgentStatusForSession: () => 'idle',
    isRunning: () => false,
    isWaiting: () => false,
    isBusy: () => false,
  },
}));
vi.mock('./providers.svelte', () => ({ providersStore: {}, loadProvidersFromApi: vi.fn() }));
vi.mock('./notes.svelte', () => ({ notesStore: {} }));
vi.mock('./goals.svelte', () => ({ goalStore: {} }));
vi.mock('./checklists.svelte', () => ({ checklistStore: {} }));

import { wsStore } from './websocket.svelte';
import { feedStore } from './feed.svelte';
import { fallbackChainStore } from './fallback-chain.svelte';

class TestWebSocket {
  static OPEN = 1;
  static CONNECTING = 0;
  readyState = 0;
  onmessage: ((event: MessageEvent) => void) | null = null;
  close = vi.fn();
  send = vi.fn();
}

let counter = 0;
/** Ordered ingress holds a gap, so each chat numbers its own events. */
const sequences = new Map<string, number>();

function receive(type: WSMessage['type'], payload: unknown, sessionId: string | undefined) {
  const key = sessionId ?? '';
  const sequence = (sequences.get(key) ?? 0) + 1;
  sequences.set(key, sequence);
  wsStore.connection!.onmessage!(
    new MessageEvent('message', {
      data: JSON.stringify({
        type,
        payload,
        sessionId,
        timestamp: sequence * 100,
        epoch: 1,
        sequence,
      }),
    }),
  );
}

function hop(sessionId: string, extra: Record<string, unknown> = {}) {
  return {
    sessionId,
    messageId: `msg-${sessionId}`,
    fromModel: 'claude-opus',
    toModel: 'gpt-5',
    fromProvider: 'anthropic',
    toProvider: 'openai',
    reason: 'usage_limit',
    stepIndex: 0,
    ...extra,
  };
}

function fallbackRows(entries: readonly { type: string; metadata?: Record<string, unknown> }[]) {
  return entries.filter((entry) => entry.type === 'system' && entry.metadata?.fallback);
}

describe('session.fallback.hop', () => {
  let active = '';
  let background = '';

  beforeEach(async () => {
    active = `hop-active-${++counter}`;
    background = `hop-background-${counter}`;
    state.activeSessionId = active;
    feedStore.activateSessionFeed(active);
    fallbackChainStore.reset();
    vi.stubGlobal('WebSocket', TestWebSocket);
    wsStore.connect();
    await waitFor(() => expect(wsStore.connection).toBeTruthy());
  });

  afterEach(() => {
    wsStore.disconnect();
    vi.unstubAllGlobals();
  });

  it('folds a manager hop into its turn as a notice row and highlights the open chat', () => {
    receive(
      'stream.delta',
      { agentId: 'kory-manager', messageId: `msg-${active}`, content: 'Working' },
      active,
    );
    receive('session.fallback.hop', hop(active), active);

    const rows = fallbackRows(feedStore.feed);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      agentId: 'system',
      metadata: {
        fallback: {
          fromProvider: 'anthropic',
          toProvider: 'openai',
          fromModel: 'claude-opus',
          toModel: 'gpt-5',
          reason: 'usage_limit',
          stepIndex: 0,
        },
      },
    });
    expect(fallbackChainStore.activeHop(active)).toMatchObject({ toModel: 'gpt-5', stepIndex: 0 });
  });

  it('keeps a background chat’s hop in that chat only', () => {
    receive('session.fallback.hop', hop(background, { messageId: '' }), background);

    expect(fallbackRows(feedStore.feed)).toHaveLength(0);
    expect(fallbackChainStore.activeHop(active)).toBeUndefined();
    expect(fallbackChainStore.activeHop(background)).toMatchObject({ sessionId: background });

    state.activeSessionId = background;
    feedStore.activateSessionFeed(background);
    expect(fallbackRows(feedStore.feed)).toHaveLength(1);
  });

  it('drops a hop with no session identity, or whose payload names another chat', () => {
    receive('session.fallback.hop', hop(active), undefined);
    receive('session.fallback.hop', hop(background), active);

    expect(fallbackRows(feedStore.feed)).toHaveLength(0);
    expect(fallbackChainStore.activeHop(active)).toBeUndefined();
    expect(fallbackChainStore.activeHop(background)).toBeUndefined();
  });

  it('shows a worker hop as a system notice without highlighting the composer', () => {
    receive(
      'session.fallback.hop',
      hop(active, { messageId: '', agentId: 'worker-7', stepIndex: 2 }),
      active,
    );

    const rows = fallbackRows(feedStore.feed);
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toMatchObject({
      fallbackAgentId: 'worker-7',
      fallback: { fromProvider: 'anthropic', toProvider: 'openai', stepIndex: 2 },
    });
    expect(fallbackChainStore.activeHop(active)).toBeUndefined();
  });
});
