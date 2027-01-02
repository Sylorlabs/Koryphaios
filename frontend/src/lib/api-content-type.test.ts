import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  session: true,
  owner: 'owner-a',
  sessionId: 'chat-a',
  project: '/repo',
  authenticate: undefined as undefined | (() => Promise<boolean>),
}));

vi.mock('$lib/stores/auth.svelte', () => ({
  authStore: {
    get user() {
      return { id: state.owner };
    },
    get token() {
      return 'Bearer test';
    },
    ensureSession: () => state.authenticate?.() ?? Promise.resolve(state.session),
  },
}));
vi.mock('$lib/demo-flags', () => ({ isDemoMode: false }));
vi.mock('$lib/demo-api', () => ({ demoFetch: vi.fn() }));
vi.mock('$lib/stores/project.svelte', () => ({
  projectStore: {
    get requestPath() {
      return state.project;
    },
    markUnavailable: (path: string) => path === state.project,
  },
}));

vi.mock('$lib/stores/sessions.svelte', () => ({
  sessionStore: {
    get activeSessionId() {
      return state.sessionId;
    },
    get sessions() {
      return [
        { id: 'chat-a', workingDirectory: '/source-a', gitWorkspace: { path: '/checkout-a' } },
      ];
    },
  },
}));

import { apiFetch } from './api.svelte';
import { deviceRouting, deviceSessionKey } from '$lib/stores/device-routing.svelte';

function lastRequest(): RequestInit {
  return (fetchMock.mock.calls.at(-1)?.[1] ?? {}) as RequestInit;
}

const fetchMock = vi.fn(
  async (_url: string | URL | Request, _init?: RequestInit) => new Response('{}', { status: 200 }),
);

describe('apiFetch body content type', () => {
  beforeEach(() => {
    state.session = true;
    state.owner = 'owner-a';
    state.sessionId = 'chat-a';
    state.project = '/repo';
    state.authenticate = undefined;
    deviceRouting.setChat(null);
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
  });

  it('defaults a string body to JSON so schema-validated routes accept it', async () => {
    await apiFetch('/api/sessions/s1/rewind/preview', {
      method: 'POST',
      body: JSON.stringify({ hash: 'abc123' }),
    });
    const headers = new Headers(lastRequest().headers);
    expect(headers.get('Content-Type')).toBe('application/json');
  });

  it('never overrides a caller-supplied content type', async () => {
    await apiFetch('/api/sessions/s1/context/a1/visibility', {
      method: 'POST',
      headers: { 'Content-Type': 'application/vnd.kory+json' },
      body: JSON.stringify({ hiddenFromAgent: true }),
    });
    expect(new Headers(lastRequest().headers).get('Content-Type')).toBe(
      'application/vnd.kory+json',
    );
  });

  it('leaves FormData bodies to the runtime boundary', async () => {
    const form = new FormData();
    form.append('file', new Blob(['x']), 'x.txt');
    await apiFetch('/api/notes', { method: 'PUT', body: form });
    expect(new Headers(lastRequest().headers).get('Content-Type')).toBeNull();
  });

  it('captures session and source project before authentication yields', async () => {
    let finish!: (value: boolean) => void;
    state.authenticate = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const request = apiFetch('/api/git/stage', { method: 'POST', body: '{}' });
    state.sessionId = 'chat-b';
    state.project = '/source-b';
    finish(true);
    await request;
    const headers = new Headers(lastRequest().headers);
    expect(headers.get('X-Koryphaios-Session')).toBe('chat-a');
    expect(headers.get('X-Koryphaios-Project')).toBe('/source-a');
  });

  it('refuses an old skill editor owner after authentication yields, without issuing a request', async () => {
    let finish!: (value: boolean) => void;
    state.authenticate = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const request = apiFetch(
      '/api/agent/skills/fixture/draft',
      {
        method: 'PUT',
        headers: { 'X-Koryphaios-Project': '/source-a', 'X-Koryphaios-Session': '' },
        body: JSON.stringify({ sourceContent: 'synthetic draft' }),
      },
      undefined,
      'owner-a',
    );
    state.owner = 'owner-b';
    state.project = '/source-b';
    state.sessionId = 'chat-b';
    finish(true);
    expect((await request).status).toBe(409);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('pins the editor project even when the selected source changes, with the same authenticated owner', async () => {
    let finish!: (value: boolean) => void;
    state.authenticate = () =>
      new Promise((resolve) => {
        finish = resolve;
      });
    const request = apiFetch(
      '/api/agent/skills/fixture/draft',
      {
        method: 'PUT',
        headers: { 'X-Koryphaios-Project': '/source-a', 'X-Koryphaios-Session': '' },
        body: '{}',
      },
      undefined,
      'owner-a',
    );
    state.project = '/source-b';
    state.sessionId = 'chat-b';
    finish(true);
    expect((await request).status).toBe(200);
    const headers = new Headers(lastRequest().headers);
    expect(headers.get('X-Koryphaios-Project')).toBe('/source-a');
    expect(headers.get('X-Koryphaios-Session')).toBe('');
  });

  it('preserves explicit routing headers', async () => {
    await apiFetch('/api/git/status', {
      headers: { 'X-Koryphaios-Session': 'explicit', 'X-Koryphaios-Project': '/explicit-source' },
    });
    const headers = new Headers(lastRequest().headers);
    expect(headers.get('X-Koryphaios-Session')).toBe('explicit');
    expect(headers.get('X-Koryphaios-Project')).toBe('/explicit-source');
  });

  it('only reports an unavailable folder while it is still selected', async () => {
    const unavailable = vi.fn();
    window.addEventListener('kory-project-unavailable', unavailable);
    const failure = () =>
      Response.json({ error: 'The selected project directory is unavailable' }, { status: 400 });
    try {
      state.project = '/source-a';
      fetchMock.mockResolvedValueOnce(failure());
      const pending = apiFetch('/api/workspace/files');
      state.sessionId = 'chat-b';
      state.project = '/source-b';
      expect((await pending).status).toBe(400);
      expect(unavailable).not.toHaveBeenCalled();

      fetchMock.mockResolvedValueOnce(failure());
      await apiFetch('/api/workspace/files', { headers: { 'X-Koryphaios-Project': '/source-a' } });
      expect(unavailable).not.toHaveBeenCalled();

      fetchMock.mockResolvedValueOnce(failure());
      await apiFetch('/api/workspace/files');
      expect(unavailable).toHaveBeenCalledTimes(1);
      expect(unavailable.mock.calls[0][0].detail.path).toBe('/source-b');
    } finally {
      window.removeEventListener('kory-project-unavailable', unavailable);
    }
  });

  it('does not synthesize a raw project path beside an explicitly pinned session', async () => {
    state.project = '/projects/项目/🚀';
    await apiFetch('/api/git/chat', {
      headers: { 'X-Koryphaios-Session': 'chat-a' },
    });
    const headers = new Headers(lastRequest().headers);
    expect(headers.get('X-Koryphaios-Session')).toBe('chat-a');
    expect(headers.get('X-Koryphaios-Project')).toBeNull();
  });

  it('adds no content type when there is no body', async () => {
    await apiFetch('/api/sessions');
    expect(new Headers(lastRequest().headers).get('Content-Type')).toBeNull();
  });

  it('uses the captured linked chat after switching away and maps the receipt', async () => {
    const chat = {
      id: 'target-chat',
      deviceId: 'desktop',
      deviceName: 'Desktop',
      title: 'Remote',
      workspaceName: 'Project',
    };
    deviceRouting.setChat(chat);
    deviceRouting.setChat(null);
    const sessionId = deviceSessionKey(chat);
    fetchMock.mockResolvedValueOnce(
      Response.json({
        ok: true,
        data: {
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            ok: true,
            data: { sessionId: chat.id, status: 'queued', clientMessageId: 'cm_original' },
          }),
        },
      }),
    );
    const response = await apiFetch('/api/messages', {
      method: 'POST',
      headers: { 'X-Koryphaios-Session': sessionId },
      body: JSON.stringify({
        sessionId,
        action: 'queue',
        expectedRunId: 'run-1',
        clientMessageId: 'cm_original',
      }),
    });
    expect(fetchMock.mock.calls.at(-1)?.[0]).toContain('/api/devices/desktop/rpc');
    expect(JSON.parse(String(lastRequest().body))).toMatchObject({
      operation: 'workbench',
      input: {
        sessionId: chat.id,
        path: '/api/messages',
        capability: 'prompt_submission',
        body: {
          sessionId: chat.id,
          action: 'queue',
          expectedRunId: 'run-1',
          clientMessageId: 'cm_original',
        },
      },
    });
    expect((await response.json()).data).toEqual({
      sessionId,
      status: 'queued',
      clientMessageId: 'cm_original',
    });
  });

  it('does not send a pinned unknown linked session to the local host', async () => {
    const response = await apiFetch('/api/messages', {
      method: 'POST',
      headers: { 'X-Koryphaios-Session': 'linked-other-unknown' },
    });
    expect(response.status).toBe(409);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('renews the provider grant only for a linked explicit Retry', async () => {
    const chat = {
      id: 'target-queue',
      deviceId: 'desktop',
      deviceName: 'Desktop',
      title: 'Remote',
      workspaceName: 'Project',
    };
    deviceRouting.setChat(chat);
    const sessionId = deviceSessionKey(chat);
    fetchMock.mockResolvedValueOnce(
      Response.json({
        ok: true,
        data: {
          status: 200,
          contentType: 'application/json',
          body: '{"ok":true,"data":[]}',
        },
      }),
    );
    await apiFetch('/api/agent/kory-manager/steering/queued-id/retry', {
      method: 'POST',
      headers: {
        'X-Koryphaios-Session': sessionId,
        'X-Koryphaios-Provider-Model': encodeURIComponent('custom:api:model'),
      },
      body: JSON.stringify({ sessionId, expectedRevision: 3 }),
    });
    expect(JSON.parse(String(lastRequest().body))).toMatchObject({
      operation: 'workbench',
      input: {
        model: 'custom:api:model',
        useLocalProviders: true,
        body: { sessionId: chat.id, expectedRevision: 3 },
      },
    });
    expect(new Headers(lastRequest().headers).has('X-Koryphaios-Provider-Model')).toBe(false);
  });
});
