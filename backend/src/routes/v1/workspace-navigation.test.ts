import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { dirname, join } from 'node:path';

const isolatedRoot = mkdtempSync(join(tmpdir(), 'kory-workspace-routes-'));
chmodSync(isolatedRoot, 0o700);
process.env.NODE_ENV = 'test';
process.env.SESSION_TOKEN_SECRET ??= 'test_only_not_for_production_aaaaaaaaaa';
process.env.KORYPHAIOS_DATA_DIR = isolatedRoot;
process.env.DATABASE_URL = `sqlite:${join(isolatedRoot, 'workspace-routes.sqlite')}`;

const { Elysia } = await import('elysia');
const { initDb } = await import('../../db');
const { buildLocalBearerToken } = await import('../../auth/local-route-auth');
const { localAuth } = await import('../../auth/local-auth');
const { errorHandler } = await import('../../middleware/error-handling');
const { workspaceRoutes } = await import('./workspace');
const { isWindows, canonicalizePath, canonicalizeExistingAncestor } =
  await import('../../runtime/platform');

const app = new Elysia().onError(errorHandler).use(workspaceRoutes);
const workspaceRoot = join(isolatedRoot, 'workspace');
let authorization = '';
let canonicalWorkspaceRoot = workspaceRoot;

beforeAll(async () => {
  await initDb();
  mkdirSync(join(workspaceRoot, 'alpha'), { recursive: true });
  canonicalWorkspaceRoot = canonical(workspaceRoot);
  authorization = buildLocalBearerToken(localAuth.createSession(['*']));
});

/** Resolve symlinks so comparisons match the canonical paths the store persists
 *  (macOS resolves /var → /private/var via realpathSync inside the store). */
/** Compare path spellings the way the OS resolves them (8.3 vs long). */
function canonPath(v: string): string {
  // On Windows the product persists the 8.3 spelling it was handed while
  // the test builds the long spelling; canonicalize through existing
  // ancestors so both sides meet in one spelling. Unix keeps strict
  // realpath-or-literal behaviour.
  if (isWindows()) return canonicalizeExistingAncestor(v);
  try {
    return canonicalizePath(v);
  } catch {
    return v;
  }
}
function canonical(path: string): string {
  try {
    return canonicalizePath(realpathSync(path));
  } catch {
    return path;
  }
}

afterAll(() => {
  localAuth.dispose();
  rmSync(isolatedRoot, { recursive: true, force: true });
});

function request(path: string, init: RequestInit = {}, authenticated = true): Request {
  const headers = new Headers(init.headers);
  if (authenticated) headers.set('authorization', authorization);
  return new Request(`http://localhost${path}`, { ...init, headers });
}

type WorkspaceResponse = {
  ok: boolean;
  data: {
    workspaceRoot: string | null;
    selectedProject: string | null;
    projects: Array<{ path: string; name: string }>;
    unavailableProject: string | null;
  };
};

async function body(response: Response): Promise<WorkspaceResponse> {
  return (await response.json()) as WorkspaceResponse;
}

describe('workspace navigation routes', () => {
  test('requires local authentication', async () => {
    expect((await app.handle(request('/api/workspace/state', {}, false))).status).toBe(401);
  });

  test('broadcasts workspace.updated on mutations', async () => {
    const { setContext } = await import('../../context');
    const broadcasts: Array<{ type: string; payload: unknown }> = [];
    setContext({
      wsManager: {
        broadcast: (message: { type: string; payload: unknown }) => {
          broadcasts.push(message);
        },
      },
    } as never);
    try {
      await app.handle(
        request('/api/workspace/open', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ root: workspaceRoot }),
        }),
      );
      await app.handle(
        request('/api/workspace/select', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ path: join(workspaceRoot, 'alpha') }),
        }),
      );
      await app.handle(request('/api/workspace/deselect', { method: 'POST' }));
      await app.handle(request('/api/workspace/acknowledge-unavailable', { method: 'POST' }));
      await app.handle(request('/api/workspace/state', { method: 'DELETE' }));

      const updates = broadcasts.filter((message) => message.type === 'workspace.updated');
      expect(updates.length).toBe(5);
      const selected = updates[1]?.payload as {
        selectedProject: string | null;
        workspaceRoot: string | null;
        seq: number;
      };
      expect(canonPath(selected.workspaceRoot ?? '')).toBe(canonPath(canonicalWorkspaceRoot));
      expect(canonPath(selected.selectedProject ?? '')).toBe(
        canonPath(join(workspaceRoot, 'alpha')),
      );
      // Sequence advances monotonically across every mutation broadcast.
      const seqs = updates.map((message) => (message.payload as { seq: number }).seq);
      for (let index = 1; index < seqs.length; index++) {
        expect(seqs[index]!).toBeGreaterThan(seqs[index - 1]!);
      }
    } finally {
      setContext({} as never);
    }
  });

  test('returns current filesystem folders and retains missing-path recovery until acknowledged', async () => {
    const opened = await app.handle(
      request('/api/workspace/open', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ root: workspaceRoot }),
      }),
    );
    expect(opened.status).toBe(200);
    expect((await body(opened)).data.projects.map((entry) => entry.name)).toEqual(['alpha']);

    renameSync(join(workspaceRoot, 'alpha'), join(workspaceRoot, 'beta'));
    mkdirSync(join(workspaceRoot, 'gamma'));
    writeFileSync(join(workspaceRoot, 'gamma', 'current.txt'), 'current');

    const refreshed = await app.handle(request('/api/workspace/state'));
    expect((await body(refreshed)).data.projects.map((entry) => entry.name)).toEqual([
      'beta',
      'gamma',
    ]);

    const selected = await app.handle(
      request('/api/workspace/select', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: join(workspaceRoot, 'gamma') }),
      }),
    );
    expect(canonPath(String((await body(selected)).data.selectedProject ?? ''))).toBe(
      canonPath(join(canonicalWorkspaceRoot, 'gamma')),
    );

    rmSync(join(workspaceRoot, 'gamma'), { recursive: true });
    const missing = await body(await app.handle(request('/api/workspace/state')));
    expect(missing.data.selectedProject).toBeNull();
    expect(canonPath(String(missing.data.unavailableProject ?? ''))).toBe(
      canonPath(join(canonicalWorkspaceRoot, 'gamma')),
    );

    const stillMissing = await body(await app.handle(request('/api/workspace/state')));
    expect(canonPath(String(stillMissing.data.unavailableProject ?? ''))).toBe(
      canonPath(join(canonicalWorkspaceRoot, 'gamma')),
    );

    const acknowledged = await body(
      await app.handle(request('/api/workspace/acknowledge-unavailable', { method: 'POST' })),
    );
    expect(acknowledged.data.unavailableProject).toBeNull();
    expect(acknowledged.data.projects.map((entry) => entry.name)).toEqual(['beta']);
  });

  test('scopes file mentions to the authenticated current project header', async () => {
    const project = join(workspaceRoot, 'beta');
    writeFileSync(join(project, 'only-here.txt'), 'current');
    const response = await app.handle(
      request('/api/workspace/files?q=only-here', {
        headers: { 'x-koryphaios-project': project },
      }),
    );
    expect(response.status).toBe(200);
    expect((await response.json()) as unknown).toEqual({ ok: true, data: ['only-here.txt'] });
  });

  test('returns a partial listing when a subtree is unreadable', async () => {
    if (isWindows()) return;
    const project = join(workspaceRoot, 'beta');
    const locked = join(project, 'locked');
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, 'secret.txt'), 'secret');
    writeFileSync(join(project, 'visible.txt'), 'visible');
    chmodSync(locked, 0o000);
    try {
      const response = await app.handle(
        request('/api/workspace/files', {
          headers: { 'x-koryphaios-project': project },
        }),
      );
      expect(response.status).toBe(200);
      const files = ((await response.json()) as { data: string[] }).data;
      expect(Array.isArray(files)).toBe(true);
      expect(files.some((f) => f.includes('secret.txt'))).toBe(false);
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  test('allocates explicit source-control roots and preserves non-Git state', async () => {
    const project = join(workspaceRoot, 'beta');
    const docs = join(project, 'docs');
    mkdirSync(docs, { recursive: true });
    const headers = {
      'content-type': 'application/json',
      'x-koryphaios-project': project,
    };
    const created = await app.handle(
      request('/api/workspace/source-control/roots', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          path: docs,
          label: 'Docs',
          access: 'read-only',
          sourceControl: 'none',
        }),
      }),
    );
    expect(created.status).toBe(200);
    expect((await created.json()) as unknown).toMatchObject({
      ok: true,
      data: { path: canonical(docs), access: 'read-only', sourceControl: 'none' },
    });
    const roots = await app.handle(request('/api/workspace/source-control/roots', { headers }));
    const rootsBody = (await roots.json()) as {
      ok: boolean;
      data: Array<Record<string, unknown>>;
    };
    expect(rootsBody.ok).toBe(true);
    expect(rootsBody.data).toContainEqual({
      id: expect.any(String),
      projectId: expect.any(String),
      path: canonical(docs),
      label: 'Docs',
      access: 'read-only',
      sourceControl: 'none',
    });
  });

  test('closing a project whose folder is gone succeeds instead of 400ing', async () => {
    const gone = join(workspaceRoot, 'delta');
    mkdirSync(gone, { recursive: true });
    await app.handle(
      request('/api/workspace/open', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ root: workspaceRoot }),
      }),
    );
    await app.handle(
      request('/api/workspace/select', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: gone }),
      }),
    );
    rmSync(gone, { recursive: true, force: true });

    // The sidebar lists the project from its chats, so the snapshot has already
    // recorded the missing folder as unavailable by the time it is closed.
    const missing = await body(await app.handle(request('/api/workspace/state')));
    expect(canonPath(String(missing.data.unavailableProject ?? ''))).toBe(
      canonPath(join(canonicalWorkspaceRoot, 'delta')),
    );

    const closed = await app.handle(
      request('/api/workspace/projects/close', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: gone }),
      }),
    );
    expect(closed.status).toBe(200);
    const payload = await body(closed);
    expect(payload.ok).toBe(true);
    expect(payload.data.selectedProject).toBeNull();
    expect(payload.data.unavailableProject).toBeNull();
    expect(canonPath(String(payload.data.workspaceRoot ?? ''))).toBe(
      canonPath(canonicalWorkspaceRoot),
    );
  });

  test('closing an empty or unknown project path is a no-op success', async () => {
    for (const path of ['', '   ', 'relative/project', join(isolatedRoot, 'never-existed')]) {
      const response = await app.handle(
        request('/api/workspace/projects/close', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ path }),
        }),
      );
      expect(response.status).toBe(200);
      expect((await body(response)).ok).toBe(true);
    }
  });

  test('browses and creates folders only inside shared host locations', async () => {
    await app.handle(
      request('/api/workspace/open', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ root: workspaceRoot }),
      }),
    );

    const outside = join(isolatedRoot, 'outside');
    mkdirSync(outside, { recursive: true });
    const escape = join(workspaceRoot, 'escape');
    symlinkSync(outside, escape, 'dir');

    const browse = await app.handle(
      request(`/api/workspace/directories?path=${encodeURIComponent(workspaceRoot)}`),
    );
    expect(browse.status).toBe(200);
    const listing = (await browse.json()) as {
      ok: boolean;
      data: { path: string; directories: Array<{ name: string; path: string }> };
    };
    expect(canonPath(String(listing.data.path ?? ''))).toBe(canonPath(canonicalWorkspaceRoot));
    expect(listing.data.directories.some((entry) => entry.name === 'escape')).toBe(false);

    const created = await app.handle(
      request('/api/workspace/directories', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ parentPath: workspaceRoot, name: 'Mobile Project' }),
      }),
    );
    expect(created.status).toBe(200);
    const createdBody = (await created.json()) as {
      ok: boolean;
      data: { path: string; name: string };
    };
    expect(createdBody.ok).toBe(true);
    expect(canonPath(createdBody.data.path)).toBe(
      canonPath(join(canonicalWorkspaceRoot, 'Mobile_Project')),
    );
    expect(createdBody.data.name).toBe('Mobile_Project');

    // The home directory is always a browse root, so a temp directory is not a
    // reliable "outside" probe: the isolated test runner sets TMPDIR under it.
    // The parent of home is outside every root the route exposes.
    const denied = await app.handle(
      request(`/api/workspace/directories?path=${encodeURIComponent(dirname(homedir()))}`),
    );
    expect(denied.status).toBe(400);
  });
});
