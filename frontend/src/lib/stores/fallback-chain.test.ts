import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyFallbackChain, type FallbackChain } from '@koryphaios/shared';

const api = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('$lib/api.svelte', () => ({
  apiFetch: api.apiFetch,
  parseJsonResponse: async (res: Response) => res.json(),
}));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));

import {
  FALLBACK_HOP_HIGHLIGHT_MS,
  fallbackChainStore,
  parseDescribedChain,
} from './fallback-chain.svelte';
import { notifySessionRemoved } from './session-removal';

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function chainOf(...models: string[]): FallbackChain {
  return {
    ...createEmptyFallbackChain(),
    steps: models.map((model) => ({ provider: 'openai', model })),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

beforeEach(() => {
  fallbackChainStore.reset();
  api.apiFetch.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('fallback chain store: project role chains', () => {
  it('loads described role chains with their step statuses', async () => {
    api.apiFetch.mockResolvedValueOnce(
      json({
        ok: true,
        data: {
          chains: {
            default: {
              ...chainOf('gpt-5', 'gpt-4.1'),
              stepStatuses: ['ready', 'provider_disconnected'],
            },
            bogus: chainOf('x'),
          },
        },
      }),
    );
    await fallbackChainStore.loadRoleChains();
    expect(api.apiFetch).toHaveBeenCalledWith('/api/agent/fallback-chain');
    expect(fallbackChainStore.roleLoaded).toBe(true);
    expect(fallbackChainStore.roleChain('default')?.stepStatuses).toEqual([
      'ready',
      'provider_disconnected',
    ]);
    expect(Object.keys(fallbackChainStore.roleChains)).toEqual(['default']);
  });

  it('shows the save optimistically, then adopts the server view', async () => {
    const pending = deferred<Response>();
    api.apiFetch.mockReturnValueOnce(pending.promise);
    const save = fallbackChainStore.saveRoleChain('worker', chainOf('gpt-5'));
    expect(fallbackChainStore.roleChain('worker')?.stepStatuses).toEqual(['pending']);
    const [, init] = api.apiFetch.mock.calls[0];
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toMatchObject({
      role: 'worker',
      chain: { steps: [{ provider: 'openai', model: 'gpt-5' }] },
    });

    pending.resolve(
      json({
        ok: true,
        data: { chains: { worker: { ...chainOf('gpt-5'), stepStatuses: ['ready'] } } },
      }),
    );
    await expect(save).resolves.toEqual({ ok: true });
    expect(fallbackChainStore.roleChain('worker')?.stepStatuses).toEqual(['ready']);
  });

  it('reverts a blocked (422) save and reports the rejected step', async () => {
    api.apiFetch.mockResolvedValueOnce(
      json({
        ok: true,
        data: { chains: { default: { ...chainOf('gpt-5'), stepStatuses: ['ready'] } } },
      }),
    );
    await fallbackChainStore.loadRoleChains();
    api.apiFetch.mockResolvedValueOnce(
      json(
        { ok: false, error: 'Step 2: nope is not a chat model offered by openai.', stepIndex: 1 },
        422,
      ),
    );
    const result = await fallbackChainStore.saveRoleChain('default', chainOf('gpt-5', 'nope'));
    expect(result).toEqual({
      ok: false,
      error: 'Step 2: nope is not a chat model offered by openai.',
      stepIndex: 1,
      status: 422,
    });
    expect(fallbackChainStore.roleChain('default')?.steps.map((s) => s.model)).toEqual(['gpt-5']);
  });

  it('reports a schema (400) rejection without a step', async () => {
    api.apiFetch.mockResolvedValueOnce(json({ ok: false, error: 'Too many steps' }, 400));
    const result = await fallbackChainStore.saveRoleChain('default', chainOf('gpt-5'));
    expect(result).toEqual({ ok: false, error: 'Too many steps', status: 400 });
    expect(fallbackChainStore.roleChain('default')).toBeNull();
  });

  it('clears a role with a null chain', async () => {
    api.apiFetch.mockResolvedValueOnce(json({ ok: true, data: { chains: {} } }));
    await fallbackChainStore.saveRoleChain('critic', null);
    expect(JSON.parse(api.apiFetch.mock.calls[0][1].body)).toEqual({ role: 'critic', chain: null });
  });
});

describe('fallback chain store: per-chat chains', () => {
  it('keeps each chat’s chain under its own session id', async () => {
    api.apiFetch.mockImplementation(async (url: string) =>
      url.includes('chat-a')
        ? json({ ok: true, data: { chain: { ...chainOf('gpt-5'), stepStatuses: ['ready'] } } })
        : json({ ok: true, data: { chain: null } }),
    );
    await fallbackChainStore.loadSessionChain('chat-a');
    await fallbackChainStore.loadSessionChain('chat-b');
    expect(api.apiFetch).toHaveBeenCalledWith('/api/sessions/chat-a/fallback-chain');
    expect(fallbackChainStore.sessionChain('chat-a')?.steps).toHaveLength(1);
    expect(fallbackChainStore.sessionChain('chat-b')).toBeNull();
    expect(fallbackChainStore.sessionLoaded('chat-c')).toBe(false);
  });

  it('resolves chat → manager → default', async () => {
    api.apiFetch.mockResolvedValueOnce(
      json({ ok: true, data: { chains: { default: chainOf('d'), manager: chainOf('m') } } }),
    );
    await fallbackChainStore.loadRoleChains();
    expect(fallbackChainStore.effectiveChain('chat-a').source).toBe('manager');
    api.apiFetch.mockResolvedValueOnce(json({ ok: true, data: { chain: chainOf('c') } }));
    await fallbackChainStore.loadSessionChain('chat-a');
    expect(fallbackChainStore.effectiveChain('chat-a')).toMatchObject({ source: 'chat' });
    expect(fallbackChainStore.effectiveChain('chat-b').source).toBe('manager');
  });

  it('reverts a rejected chat save and reads the step from the backend message', async () => {
    api.apiFetch.mockResolvedValueOnce(
      json(
        { ok: false, error: 'Step 3: anthropic-x is not a chat model offered by anthropic.' },
        400,
      ),
    );
    const result = await fallbackChainStore.saveSessionChain('chat-a', chainOf('a', 'b', 'c'));
    expect(result).toMatchObject({ ok: false, stepIndex: 2, status: 400 });
    expect(fallbackChainStore.sessionLoaded('chat-a')).toBe(false);
  });

  it('deletes the chat override with DELETE', async () => {
    api.apiFetch.mockResolvedValueOnce(json({ ok: true, data: { chain: chainOf('x') } }));
    await fallbackChainStore.loadSessionChain('chat-a');
    api.apiFetch.mockResolvedValueOnce(json({ ok: true, data: { chain: null } }));
    await fallbackChainStore.clearSessionChain('chat-a');
    expect(api.apiFetch.mock.calls[1]).toEqual([
      '/api/sessions/chat-a/fallback-chain',
      { method: 'DELETE' },
    ]);
    expect(fallbackChainStore.sessionChain('chat-a')).toBeNull();
  });

  it('refuses a save with no chat', async () => {
    const result = await fallbackChainStore.saveSessionChain('', chainOf('x'));
    expect(result.ok).toBe(false);
    expect(api.apiFetch).not.toHaveBeenCalled();
  });
});

describe('fallback chain store: hops', () => {
  const hop = {
    messageId: 'm1',
    fromModel: 'claude-opus',
    toModel: 'gpt-5',
    toProvider: 'openai',
    reason: 'usage_limit',
    stepIndex: 1,
  };

  it('records a manager hop only for its own chat and expires it', () => {
    vi.useFakeTimers();
    fallbackChainStore.noteHop('chat-a', { ...hop, sessionId: 'chat-a' });
    expect(fallbackChainStore.activeHop('chat-a')).toMatchObject({
      toModel: 'gpt-5',
      stepIndex: 1,
    });
    expect(fallbackChainStore.activeHop('chat-b')).toBeUndefined();
    vi.advanceTimersByTime(FALLBACK_HOP_HIGHLIGHT_MS + 1);
    expect(fallbackChainStore.activeHop('chat-a')).toBeUndefined();
  });

  it('ignores a payload that names another chat, and malformed payloads', () => {
    expect(fallbackChainStore.noteHop('chat-a', { ...hop, sessionId: 'chat-b' })).toBeNull();
    expect(fallbackChainStore.noteHop('chat-a', { ...hop, reason: 'weird' })).toBeNull();
    expect(fallbackChainStore.noteHop('', hop)).toBeNull();
    expect(fallbackChainStore.activeHop('chat-a')).toBeUndefined();
    expect(fallbackChainStore.activeHop('chat-b')).toBeUndefined();
  });

  it('does not highlight the composer for a worker hop', () => {
    const record = fallbackChainStore.noteHop('chat-a', {
      ...hop,
      messageId: '',
      agentId: 'worker-1',
    });
    expect(record?.agentId).toBe('worker-1');
    expect(fallbackChainStore.activeHop('chat-a')).toBeUndefined();
  });

  it('forgets a deleted chat', async () => {
    api.apiFetch.mockResolvedValueOnce(json({ ok: true, data: { chain: chainOf('x') } }));
    await fallbackChainStore.loadSessionChain('chat-a');
    fallbackChainStore.noteHop('chat-a', hop);
    notifySessionRemoved('chat-a');
    expect(fallbackChainStore.sessionLoaded('chat-a')).toBe(false);
    expect(fallbackChainStore.activeHop('chat-a')).toBeUndefined();
  });
});

describe('parseDescribedChain', () => {
  it('reads unknown statuses as unverified and normalizes the chain', () => {
    const parsed = parseDescribedChain({
      steps: [{ model: 'openai:gpt-5' }],
      stepStatuses: ['nonsense'],
    });
    expect(parsed?.steps).toEqual([{ provider: 'openai', model: 'gpt-5' }]);
    expect(parsed?.stepStatuses).toEqual(['model_unverified']);
    expect(parseDescribedChain(null)).toBeNull();
  });
});
