// Idempotent send: every send carries a clientMessageId; a dropped connection
// is retried with the SAME id (the server ledger replays the first result),
// and HTTP answers are never retried.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  fetchMessages: vi.fn(async (): Promise<unknown[]> => []),
}));

vi.mock('./sessions.svelte', () => ({
  sessionStore: {
    activeSessionId: 'send-1',
    getMessageDisplayBoundary: () => undefined,
    getMessagePageInfo: () => undefined,
    fetchMessages: state.fetchMessages,
    fetchSessions: vi.fn(async () => undefined),
  },
}));
vi.mock('./auth.svelte', () => ({ authStore: { ensureSession: async () => true, token: 't' } }));
vi.mock('$lib/utils/api-url', () => ({
  apiUrl: (path: string) => path,
  getWsUrl: () => 'ws://x/ws',
}));
vi.mock('$lib/api.svelte', () => ({
  apiFetch: (path: string, init?: RequestInit) => state.apiFetch(path, init),
  parseJsonResponse: async (response: Response) => response.json(),
}));
vi.mock('./providers.svelte', () => ({ providersStore: {}, loadProvidersFromApi: vi.fn() }));
vi.mock('./notes.svelte', () => ({ notesStore: {} }));
vi.mock('./goals.svelte', () => ({ goalStore: {} }));
vi.mock('./checklists.svelte', () => ({ checklistStore: {} }));

import { wsStore } from './websocket.svelte';
import { feedStore } from './feed.svelte';
import { toastStore } from './toast.svelte';

const ok = (messageId: string) =>
  new Response(
    JSON.stringify({ ok: true, data: { status: 'processing', runId: 'r1', messageId } }),
  );

function postedBodies() {
  return state.apiFetch.mock.calls
    .filter(([path, init]) => path === '/api/messages' && init?.method === 'POST')
    .map(([, init]) => JSON.parse(String(init.body)) as { clientMessageId?: string });
}

describe('idempotent send', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    state.apiFetch.mockReset();
    toastStore.clear();
    state.fetchMessages.mockClear();
    // Anything other than the queued send responses (client-error reports,
    // session refreshes) gets a harmless ok body.
    state.apiFetch.mockImplementation(async () => new Response(JSON.stringify({ ok: true })));
    feedStore.activateSessionFeed('send-1');
  });
  afterEach(() => { toastStore.clear(); vi.useRealTimers(); });

  it('retries a dropped connection with the same clientMessageId and adopts the server id', async () => {
    state.fetchMessages.mockResolvedValueOnce([
      { id: 'server-msg-1', role: 'user', content: 'hello', createdAt: 1 },
    ]);
    state.apiFetch
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(ok('server-msg-1'));
    const sent = wsStore.sendMessage('send-1', 'hello');
    await vi.runAllTimersAsync();
    expect(await sent).toBe(true);
    const bodies = postedBodies();
    expect(bodies).toHaveLength(2);
    expect(bodies[0].clientMessageId).toMatch(/^cm_[0-9a-f]{32}$/);
    expect(bodies[1].clientMessageId).toBe(bodies[0].clientMessageId);
    const users = feedStore.feed.filter((row) => row.type === 'user_message');
    expect(users).toHaveLength(1);
    expect(users[0].metadata?.messageId).toBe('server-msg-1');
  });

  it('never retries an HTTP answer, and each new send gets a new id', async () => {
    state.apiFetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: false, error: 'busy' }), { status: 409 }),
    );
    const first = wsStore.sendMessage('send-1', 'one');
    await vi.runAllTimersAsync();
    expect(await first).toBe(false);
    state.apiFetch.mockResolvedValueOnce(ok('server-msg-2'));
    const second = wsStore.sendMessage('send-1', 'two');
    await vi.runAllTimersAsync();
    expect(await second).toBe(true);
    const bodies = postedBodies();
    expect(bodies).toHaveLength(2);
    expect(bodies[1].clientMessageId).not.toBe(bodies[0].clientMessageId);
  });

  it('does not project a queued message into the active conversation', async () => {
    state.apiFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          data: { status: 'queued', steeringCommandId: 'queue-1' },
        }),
      ),
    );
    const before = feedStore.feed.filter((row) => row.type === 'user_message').length;
    expect(
      await wsStore.sendMessage(
        'send-1',
        'wait for the turn',
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { action: 'queue', expectedRunId: 'earlier-run' },
      ),
    ).toBe(true);
    expect(state.fetchMessages).not.toHaveBeenCalled();
    expect(feedStore.feed.filter((row) => row.type === 'user_message')).toHaveLength(before);
  });
});


describe('safe-point steering receipts', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    state.apiFetch.mockReset();
    state.fetchMessages.mockClear();
    toastStore.clear();
    state.apiFetch.mockImplementation(async () => new Response(JSON.stringify({ ok: true })));
    feedStore.activateSessionFeed('send-1');
  });
  afterEach(() => { toastStore.clear(); vi.useRealTimers(); });

  it.each([
    ['queued', 'unsupported', 'Steer queued for the next safe point'],
    ['queued', 'late', 'Steer queued for the next safe point'],
    ['processing', 'unsupported', 'Steer accepted at a safe point'],
    ['running', 'late', 'Steer accepted at a safe point'],
    ['uncertain', 'unsupported', 'Delivery unconfirmed · not resent automatically. Review the queue before retrying.'],
    ['queued', 'uncertain', 'Delivery unconfirmed · not resent automatically. Review the queue before retrying.'],
  ])('reports %s/%s truthfully without changing the selected route', async (status, delivery, notice) => {
    state.apiFetch.mockResolvedValueOnce(new Response(JSON.stringify({
      ok: true, data: { status, delivery, steeringCommandId: 'safe-point-fixture' },
    })));
    expect(await wsStore.sendMessage(
      'send-1', 'Fixture correction', 'unorouter:fixture-model', 'high',
      undefined, undefined, 'reject', { temperature: 0 }, undefined,
      { action: 'steer', expectedRunId: 'owner-run' }, 'fixture-account',
    )).toBe(true);
    expect(postedBodies()).toHaveLength(1);
    expect(postedBodies()[0]).toMatchObject({
      sessionId: 'send-1', model: 'unorouter:fixture-model', accountId: 'fixture-account',
      reasoningLevel: 'high', modelParameters: { temperature: 0 },
      action: 'steer', expectedRunId: 'owner-run',
    });
    expect(toastStore.toasts.map((toast) => toast.message)).toEqual([notice]);
    expect(state.fetchMessages).not.toHaveBeenCalled();
  });

  it('does not label explicit Queue as steering', async () => {
    state.apiFetch.mockResolvedValueOnce(new Response(JSON.stringify({
      ok: true, data: { status: 'queued', steeringCommandId: 'explicit-queue-fixture' },
    })));
    expect(await wsStore.sendMessage(
      'send-1', 'Wait', 'unorouter:fixture-model', 'high',
      undefined, undefined, undefined, undefined, undefined,
      { action: 'queue', expectedRunId: 'owner-run' }, 'fixture-account',
    )).toBe(true);
    expect(postedBodies()).toHaveLength(1);
    expect(postedBodies()[0]).toMatchObject({ action: 'queue', accountId: 'fixture-account', model: 'unorouter:fixture-model' });
    expect(toastStore.toasts).toHaveLength(0);
  });
});
