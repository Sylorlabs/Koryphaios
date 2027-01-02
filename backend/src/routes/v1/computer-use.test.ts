import { describe, expect, it } from 'bun:test';
import { Elysia } from 'elysia';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ComputerAction, ComputerPlatformAdapter, ComputerTarget } from '@koryphaios/shared';
import { recordRequestPeer } from '../../auth/request-peer';

process.env.NODE_ENV = 'test';
process.env.SESSION_TOKEN_SECRET ??= 'test_only_not_for_production_aaaaaaaaaa';
const { localAuth } = await import('../../auth/local-auth');
const { buildLocalBearerToken } = await import('../../auth/local-route-auth');
const { createComputerUseRoutes } = await import('./computer-use');
const { loadAgentSettings, saveAgentSettings } = await import('../../agent-settings');
const { agentSettingsRoutes } = await import('./agent-settings');

const editor = { appId: 'host.editor', windowId: '1', pid: 1, title: 'Editor' };
const testPng =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aY1sAAAAASUVORK5CYII=';
const captureUrl = 'http://localhost/api/v1/computer-use/capture-window';

function fixture({
  targets = [editor],
  image,
}: { targets?: ComputerTarget[]; image?: string } = {}) {
  let discoveries = 0;
  let statuses = 0;
  const captures: ComputerAction[] = [];
  const adapter: ComputerPlatformAdapter = {
    status: async () => {
      statuses++;
      return {
        platform: 'test',
        available: true,
        capabilities: image === undefined ? ['discover'] : ['discover', 'observe'],
        limitations: [],
      };
    },
    execute: async (action) => {
      if (action.kind === 'observe') {
        captures.push(action);
        return { imageBase64: image };
      }
      discoveries++;
      return { targets };
    },
  };
  return {
    app: new Elysia().use(createComputerUseRoutes(adapter)),
    discoveries: () => discoveries,
    statuses: () => statuses,
    captures,
  };
}

function captureRequest(
  target: Pick<ComputerTarget, 'appId' | 'windowId'>,
  token?: string,
): Request {
  const headers = new Headers({ 'content-type': 'application/json' });
  if (token) headers.set('authorization', token);
  return new Request(captureUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ appId: target.appId, windowId: target.windowId }),
  });
}

describe('authenticated computer settings routes', () => {
  it('requires current human revision and prevents stale settings saves from undoing Stop', async () => {
    const f = fixture();
    f.app.use(agentSettingsRoutes);
    const root = mkdtempSync(join(tmpdir(), 'kory-computer-revision-'));
    const auth = localAuth.createSession();
    const headers = {
      authorization: buildLocalBearerToken(auth),
      'x-koryphaios-project': root,
      'content-type': 'application/json',
    };
    const url = 'http://localhost/api/agent/settings';
    try {
      const loaded = await (await f.app.handle(new Request(url, { headers }))).json();
      const patch = {
        computerUse: { ...loaded.data.computerUse, enabled: true },
        computerUseRevision: loaded.data.computerUseRevision,
        toolPermissionOwner: loaded.data.toolPermissionOwner.id,
      };
      const saved = await f.app.handle(
        new Request(url, { method: 'PUT', headers, body: JSON.stringify(patch) }),
      );
      expect(saved.status).toBe(200);
      const savedData = await saved.json();
      expect(loadAgentSettings(root).computerUse.enabled).toBe(true);
      await f.app.handle(
        new Request('http://localhost/api/v1/computer-use/stop', { method: 'POST', headers }),
      );
      const stale = await f.app.handle(
        new Request(url, {
          method: 'PUT',
          headers,
          body: JSON.stringify({
            ...patch,
            computerUseRevision: savedData.data.computerUseRevision,
          }),
        }),
      );
      expect(stale.status).toBe(409);
      expect(loadAgentSettings(root).computerUse.enabled).toBe(false);
      const noRevision = await f.app.handle(
        new Request(url, {
          method: 'PUT',
          headers,
          body: JSON.stringify({
            computerUse: patch.computerUse,
            toolPermissionOwner: patch.toolPermissionOwner,
          }),
        }),
      );
      expect(noRevision.status).toBe(409);
    } finally {
      localAuth.revokeSession(auth.sessionId);
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('denies unauthenticated status, discovery and stop without touching native APIs', async () => {
    const f = fixture();
    for (const [path, method] of [
      ['status', 'GET'],
      ['apps', 'GET'],
      ['stop', 'POST'],
    ]) {
      const response = await f.app.handle(
        new Request(`http://localhost/api/v1/computer-use/${path}`, { method }),
      );
      expect(response.status).toBe(401);
    }
    expect(f.discoveries()).toBe(0);
    expect(f.statuses()).toBe(0);
  });
  it('status does not scan apps; explicit authenticated discovery works while agent control is disabled', async () => {
    const f = fixture();
    const root = mkdtempSync(join(tmpdir(), 'kory-computer-route-'));
    const auth = localAuth.createSession();
    const headers = { authorization: buildLocalBearerToken(auth), 'x-koryphaios-project': root };
    try {
      const status = await f.app.handle(
        new Request('http://localhost/api/v1/computer-use/status', { headers }),
      );
      expect(status.status).toBe(200);
      expect((await status.json()).data.enabled).toBe(true);
      expect(f.discoveries()).toBe(0);
      const apps = await f.app.handle(
        new Request('http://localhost/api/v1/computer-use/apps', { headers }),
      );
      expect(apps.status).toBe(200);
      expect((await apps.json()).data.targets[0].appId).toBe('host.editor');
      expect(f.discoveries()).toBe(1);
    } finally {
      localAuth.revokeSession(auth.sessionId);
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('returns actual adapter fixture identities to settings without titles or grants', async () => {
    const targets: ComputerTarget[] = [
      editor,
      {
        appId: 'macos:/Applications/Fixture.app/Contents/MacOS/Fixture',
        windowId: '2',
        pid: 2,
        title: 'Private fixture',
      },
      {
        appId: 'desktop:macos:1',
        windowId: 'display:1',
        pid: 1,
        title: 'Display title',
        scope: 'desktop',
      },
    ];
    const f = fixture({ targets });
    const root = mkdtempSync(join(tmpdir(), 'kory-computer-discovery-'));
    const auth = localAuth.createSession();
    const headers = { authorization: buildLocalBearerToken(auth), 'x-koryphaios-project': root };
    try {
      const response = await f.app.handle(
        new Request('http://localhost/api/v1/computer-use/apps?settings=1', { headers }),
      );
      expect(response.status).toBe(200);
      expect((await response.json()).data.targets).toEqual(
        targets.map((t) => ({ ...t, title: '' })),
      );
      expect(f.discoveries()).toBe(1);
      expect(f.captures).toEqual([]);
      expect(loadAgentSettings(root).computerUse.apps).toEqual([]);
    } finally {
      localAuth.revokeSession(auth.sessionId);
      rmSync(root, { recursive: true, force: true });
    }
  });
  it('stop persists disabled state for the selected project', async () => {
    const f = fixture();
    const root = mkdtempSync(join(tmpdir(), 'kory-computer-route-'));
    const auth = localAuth.createSession();
    try {
      const settings = loadAgentSettings(root);
      settings.computerUse.enabled = true;
      saveAgentSettings(root, settings);
      const response = await f.app.handle(
        new Request('http://localhost/api/v1/computer-use/stop', {
          method: 'POST',
          headers: { authorization: buildLocalBearerToken(auth), 'x-koryphaios-project': root },
        }),
      );
      expect(response.status).toBe(200);
      expect((await response.json()).data.enabled).toBe(false);
      expect(loadAgentSettings(root).computerUse.enabled).toBe(false);
    } finally {
      localAuth.revokeSession(auth.sessionId);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('composer window screenshots', () => {
  it('rejects unauthenticated and remote requests before discovery', async () => {
    const f = fixture({ image: testPng });
    const auth = localAuth.createSession();
    try {
      expect((await f.app.handle(captureRequest(editor))).status).toBe(401);
      const request = captureRequest(editor, buildLocalBearerToken(auth));
      recordRequestPeer(request, '192.168.1.5');
      expect((await f.app.handle(request)).status).toBe(403);
      expect(f.statuses()).toBe(0);
      expect(f.captures).toEqual([]);
    } finally {
      localAuth.revokeSession(auth.sessionId);
    }
  });

  it('returns an uncached PNG from the exact selected window', async () => {
    const other = { ...editor, windowId: '2' };
    const f = fixture({ targets: [editor, other], image: testPng });
    const auth = localAuth.createSession();
    try {
      const response = await f.app.handle(captureRequest(other, buildLocalBearerToken(auth)));
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('image/png');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(Buffer.from(await response.arrayBuffer()).toString('base64')).toBe(testPng);
      expect(f.captures).toEqual([{ kind: 'observe', target: other, purpose: 'attachment' }]);
    } finally {
      localAuth.revokeSession(auth.sessionId);
    }
  });

  it('refuses ambiguous, stale, or non-window target identities', async () => {
    const display: ComputerTarget = { ...editor, windowId: 'display:1', scope: 'desktop' };
    const browser: ComputerTarget = { ...editor, windowId: 'tab:1', scope: 'browser-tab' };
    const f = fixture({ targets: [editor, editor, display, browser], image: testPng });
    const auth = localAuth.createSession();
    try {
      const token = buildLocalBearerToken(auth);
      for (const target of [editor, display, browser, { ...editor, windowId: 'closed' }]) {
        expect((await f.app.handle(captureRequest(target, token))).status).toBe(409);
      }
      expect(f.captures).toEqual([]);
    } finally {
      localAuth.revokeSession(auth.sessionId);
    }
  });

  it('rejects invalid PNG dimensions before responding with image content', async () => {
    const png = Buffer.from(testPng, 'base64');
    png.writeUInt32BE(8193, 16);
    const f = fixture({ image: png.toString('base64') });
    const auth = localAuth.createSession();
    try {
      const response = await f.app.handle(captureRequest(editor, buildLocalBearerToken(auth)));
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        ok: false,
        error: 'Window capture exceeds the image size limit',
      });
    } finally {
      localAuth.revokeSession(auth.sessionId);
    }
  });
});
