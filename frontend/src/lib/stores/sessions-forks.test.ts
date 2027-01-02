import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}));

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/api.svelte', () => ({ apiFetch: mocks.apiFetch }));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('./toast.svelte', () => ({ toastStore: { success: mocks.success, error: mocks.error } }));
vi.mock('./session-subscriptions', () => ({ notifySessionUnsubscribed: vi.fn() }));
vi.mock('./project.svelte', () => ({
  projectStore: {
    workspaceRoot: null,
    currentPath: '/tmp/project',
    scope: 'project',
    setScope: vi.fn(),
  },
}));

import { sessionStore, type LifecycleSession } from './sessions.svelte';

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function session(id: string, overrides: Partial<LifecycleSession> = {}): LifecycleSession {
  return {
    id,
    title: `Chat ${id}`,
    workingDirectory: '/tmp/project',
    messageCount: 2,
    totalTokensIn: 0,
    totalTokensOut: 0,
    totalCost: 0,
    version: 1,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

function lastToastAction(): { label: string; run: () => void } {
  const options = mocks.success.mock.calls.at(-1)?.[1] as {
    action: { label: string; run: () => void };
  };
  return options.action;
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionStore.seedDemoSessions([session('source', { title: 'Design review' })], 'source');
});

describe('forking a chat', () => {
  it('forks at a message, opens the fork, and offers a toast link back to the source', async () => {
    const fork = session('fork-1', {
      title: 'Design review (fork)',
      forkedFromSessionId: 'source',
      forkedFromMessageId: 'm-3',
      forkedAt: 5_000,
      updatedAt: 5_000,
    });
    mocks.apiFetch.mockResolvedValueOnce(
      response({ ok: true, data: fork, copiedMessageCount: 3, forkMessageId: 'm-3-copy' }),
    );

    await expect(sessionStore.forkSession('source', 'm-3')).resolves.toBe('fork-1');

    const [url, init] = mocks.apiFetch.mock.calls[0]!;
    expect(url).toBe('/api/sessions/source/fork');
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ messageId: 'm-3' });
    expect(sessionStore.activeSessionId).toBe('fork-1');
    expect(sessionStore.sessions.map((item) => item.id)).toContain('fork-1');
    expect(mocks.success).toHaveBeenCalledWith('Forked into a new chat', expect.anything());

    const action = lastToastAction();
    expect(action.label).toBe('Back to Design review');
    action.run();
    expect(sessionStore.activeSessionId).toBe('source');
  });

  it('forks at the latest finished point when no message is given', async () => {
    mocks.apiFetch.mockResolvedValueOnce(
      response({ ok: true, data: session('fork-2', { forkedFromSessionId: 'source' }) }),
    );
    await sessionStore.forkSession('source');
    const [, init] = mocks.apiFetch.mock.calls[0]!;
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({});
  });

  it.each([
    [400, 'This chat has no finished message to fork from yet.'],
    [404, 'That message is no longer in this chat.'],
    [409, 'That turn is still running. Fork once it finishes.'],
  ])('explains a %i refusal and stays on the source', async (status, message) => {
    mocks.apiFetch.mockResolvedValueOnce(response({ ok: false }, status));
    await expect(sessionStore.forkSession('source', 'm-1')).resolves.toBeNull();
    expect(mocks.error).toHaveBeenCalledWith(message);
    expect(sessionStore.activeSessionId).toBe('source');
  });

  it('prefers the backend detail over the generic refusal', async () => {
    mocks.apiFetch.mockResolvedValueOnce(
      response({ ok: false, error: 'Turn r-9 is running' }, 409),
    );
    await sessionStore.forkSession('source', 'm-1');
    expect(mocks.error).toHaveBeenCalledWith('Turn r-9 is running');
  });
});

describe('merging a fork back', () => {
  it('posts the mode for the fork and applies both returned chats', async () => {
    sessionStore.seedDemoSessions(
      [session('source'), session('fork-1', { forkedFromSessionId: 'source' })],
      'fork-1',
    );
    const merged = session('fork-1', {
      forkedFromSessionId: 'source',
      forkMergedAt: 9_000,
      version: 2,
    });
    const source = session('source', { messageCount: 3, version: 2, updatedAt: 9_000 });
    mocks.apiFetch.mockResolvedValueOnce(
      response({
        ok: true,
        data: { fork: merged, source, messageId: 'forkmerge-fork-1', mode: 'summary' },
      }),
    );

    await expect(sessionStore.mergeFork('fork-1', 'summary')).resolves.toBe(true);

    const [url, init] = mocks.apiFetch.mock.calls[0]!;
    expect(url).toBe('/api/sessions/fork-1/merge-fork');
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ mode: 'summary' });
    expect(sessionStore.getSession('fork-1')?.forkMergedAt).toBe(9_000);
    expect(sessionStore.getSession('source')?.messageCount).toBe(3);
    // Merging never moves the reader; the toast links to the source instead.
    expect(sessionStore.activeSessionId).toBe('fork-1');
    lastToastAction().run();
    expect(sessionStore.activeSessionId).toBe('source');
  });

  it('reports a refused merge', async () => {
    mocks.apiFetch.mockResolvedValueOnce(response({ ok: false }, 409));
    await expect(sessionStore.mergeFork('fork-1', 'messages')).resolves.toBe(false);
    expect(mocks.error).toHaveBeenCalledWith(
      'Wait for active work in both chats to finish before merging.',
    );
  });
});
