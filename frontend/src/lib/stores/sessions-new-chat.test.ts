import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  notifySessionUnsubscribed: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}));

vi.mock('$app/environment', () => ({ browser: true }));
vi.mock('$lib/api.svelte', () => ({ apiFetch: mocks.apiFetch }));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('./toast.svelte', () => ({
  toastStore: {
    success: mocks.success,
    error: mocks.error,
  },
}));
vi.mock('./session-subscriptions', () => ({
  notifySessionUnsubscribed: mocks.notifySessionUnsubscribed,
}));
vi.mock('./project.svelte', () => ({
  projectStore: {
    workspaceRoot: null,
    currentPath: '/tmp/project',
    scope: 'project',
    setScope: vi.fn(),
  },
}));

import { loadComposerSessionState, saveComposerSessionState } from './composer-session-state';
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
    totalTokensIn: 10,
    totalTokensOut: 20,
    totalCost: 0.01,
    version: 1,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

/** A freshly created chat the user has already sent a message in: still on the
 *  default title, so the sidebar renders the naming pulse instead of a name. */
const unnamedSentChat = session('new-chat', {
  title: 'New Session',
  messageCount: 1,
  updatedAt: 5_000,
  version: 3,
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('side chat creation', () => {
  it('keeps the parent selected and uses its isolated checkout for the new chat', async () => {
    const checkout = {
      path: '/tmp/checkout',
      repositoryPath: '/tmp/project',
      branch: 'weekly-view',
      baseCommit: 'abc',
    };
    sessionStore.seedDemoSessions([session('one', { gitWorkspace: checkout })], 'one');
    mocks.apiFetch.mockResolvedValueOnce(
      response({ ok: true, data: session('side', { workingDirectory: checkout.path }) }),
    );
    expect(await sessionStore.createSideChat('one')).toBe('side');
    expect(mocks.apiFetch.mock.calls[0][0]).toBe('/api/sessions/one/fork');
    expect(JSON.parse(mocks.apiFetch.mock.calls[0][1].body)).toEqual({ sideChat: true });
    expect(sessionStore.sessions.find((item) => item.id === 'side')?.workingDirectory).toBe(
      checkout.path,
    );
    expect(sessionStore.activeSessionId).toBe('one');
    expect(sessionStore.sessions.map((item) => item.id)).toContain('side');
  });

  it('captures parent settings once before the network response, then preserves independent edits', async () => {
    sessionStore.seedDemoSessions([session('one')], 'one');
    const settings = {
      model: 'openai:model-one',
      reasoningLevel: 'high',
      speedTier: 'priority',
      modelParameters: { temperature: 0.2 },
      criticMode: 'always' as const,
      permissionMode: 'ask' as const,
      agentExecutionMode: 'multi' as const,
      worktreeMode: 'always' as const,
    };
    saveComposerSessionState('one', settings);
    let resolve!: (value: Response) => void;
    mocks.apiFetch.mockReturnValueOnce(
      new Promise<Response>((done) => {
        resolve = done;
      }),
    );
    const opening = sessionStore.createSideChat('one');
    saveComposerSessionState('one', { ...settings, model: 'parent-later' });
    resolve(response({ ok: true, data: session('side-snapshot') }));
    expect(await opening).toBe('side-snapshot');
    expect(loadComposerSessionState('side-snapshot')).toMatchObject({
      model: settings.model,
      reasoningLevel: 'high',
      speedTier: 'priority',
      modelParameters: { temperature: 0.2 },
      permissionMode: 'ask',
      agentExecutionMode: 'multi',
      worktreeMode: 'always',
    });
    saveComposerSessionState('side-snapshot', { ...settings, model: 'child-edited' });
    expect(loadComposerSessionState('one').model).toBe('parent-later');
    expect(sessionStore.activeSessionId).toBe('one');
  });

  it('keeps a temporary side chat out of navigation until explicitly saved', async () => {
    sessionStore.seedDemoSessions([session('parent')], 'parent');
    const child = session('temporary-side', {
      parentSessionId: 'parent',
      forkedFromSessionId: 'parent',
      temporarySideChat: true,
      composerControls: { provider: 'openai', model: 'fixture', revision: 1 },
    });
    mocks.apiFetch.mockResolvedValueOnce(response({ ok: true, data: child }));
    expect(await sessionStore.createSideChat('parent')).toBe(child.id);
    expect(sessionStore.sessions.map((item) => item.id)).toContain(child.id);
    expect(sessionStore.filteredSessions.map((item) => item.id)).not.toContain(child.id);
    expect(sessionStore.sessionsForProject('/tmp/project').map((item) => item.id)).not.toContain(
      child.id,
    );
    mocks.apiFetch.mockResolvedValueOnce(
      response({ ok: true, data: { ...child, temporarySideChat: undefined, version: 2 } }),
    );
    expect(await sessionStore.saveSideChat(child.id)).toBe(true);
    expect(mocks.apiFetch.mock.calls.at(-1)?.[0]).toBe(
      '/api/sessions/temporary-side/save-side-chat',
    );
    expect(sessionStore.filteredSessions.map((item) => item.id)).toContain(child.id);
    expect(sessionStore.getSession(child.id)?.composerControls).toEqual(child.composerControls);
    expect(sessionStore.activeSessionId).toBe('parent');
  });

  it('cannot fall back to another project or a different active parent', async () => {
    sessionStore.seedDemoSessions([session('one', { workingDirectory: undefined })], 'one');
    expect(await sessionStore.createSideChat('one')).toBeNull();
    expect(await sessionStore.createSideChat('other')).toBeNull();
    expect(mocks.apiFetch).not.toHaveBeenCalled();
  });
});

describe('new chat stays visible after a message is sent, before renaming', () => {
  it('survives a session-list refresh that started before the chat was created', async () => {
    sessionStore.seedDemoSessions([session('one'), session('two')], 'one');

    // A list refresh is already in flight (startup / reconnect / a previous
    // send) when the new chat is created and its first message is sent. Its
    // snapshot predates the new chat, so it does not contain the new id.
    let resolveList!: (value: Response) => void;
    mocks.apiFetch.mockImplementationOnce(
      () => new Promise<Response>((resolve) => (resolveList = resolve)),
    );
    const refresh = sessionStore.fetchSessions();

    // The new chat is created (POST upserts it locally, then invalidates the
    // in-flight refresh) and the send path coalesces onto that same refresh.
    mocks.apiFetch.mockResolvedValueOnce(response({ ok: true, data: unnamedSentChat }));
    expect(await sessionStore.createSession({ workingDirectory: '/tmp/project' })).toBe('new-chat');
    expect(sessionStore.sessions.map((item) => item.id)).toContain('new-chat');

    const coalesced = sessionStore.fetchSessions();
    resolveList(response({ ok: true, data: [session('one'), session('two')] }));
    await Promise.all([refresh, coalesced]);

    // The stale snapshot must not erase the sent-but-unnamed chat.
    expect(sessionStore.sessions.map((item) => item.id)).toContain('new-chat');
    expect(sessionStore.sessions.find((item) => item.id === 'new-chat')?.title).toBe('New Session');
    expect(sessionStore.sessions.find((item) => item.id === 'new-chat')?.messageCount).toBe(1);

    // Switching to another chat does not drop it either.
    sessionStore.activeSessionId = 'one';
    expect(sessionStore.sessions.map((item) => item.id)).toContain('new-chat');
  });

  it('keeps a locally-known chat a racing refresh has not returned yet', async () => {
    sessionStore.seedDemoSessions([session('one')], 'one');

    // Cross-window / WS-created chat lands locally before the next refresh.
    sessionStore.handleSessionUpdate(unnamedSentChat);
    expect(sessionStore.sessions.map((item) => item.id)).toContain('new-chat');

    // The refresh snapshot was taken before that chat existed server-side in
    // this read (replication / read-your-writes lag): it must not erase it.
    mocks.apiFetch.mockResolvedValueOnce(
      response({ ok: true, data: [session('one'), session('two')] }),
    );
    await sessionStore.fetchSessions();

    expect(sessionStore.sessions.map((item) => item.id)).toEqual(
      expect.arrayContaining(['one', 'two', 'new-chat']),
    );
  });
});
