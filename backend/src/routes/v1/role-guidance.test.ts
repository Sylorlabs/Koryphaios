import { expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { localAuth } from '../../auth/local-auth';
import { buildLocalBearerToken } from '../../auth/local-route-auth';
import { errorHandler } from '../../middleware/error-handling';
import { agentSettingsRoutes } from './agent-settings';
import { registerWorkspaceRoot } from '../../memory/unified-memory';
import { canonicalizePath } from '../../runtime/platform';

test('role endpoint authorizes and pins exact Unicode project, preserves legacy and unrelated sibling settings, rejects stale write', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'kory-role-route-')));
  try {
    registerWorkspaceRoot(root);
    const alpha = join(root, 'Alpha 日本');
    const beta = join(root, 'Beta');
    mkdirSync(alpha);
    mkdirSync(beta);
    const canonicalAlpha = canonicalizePath(alpha);
    const canonicalBeta = canonicalizePath(beta);
    const legacy = {
      general: 'legacy general',
      ui: 'legacy ui',
      backend: 'legacy backend',
      review: 'legacy review',
    };
    const shared = {
      agentSettings: {
        managerNotes: legacy,
        managerModelAccess: { general: ['fixture:model'] },
        permissionMode: 'ask',
      },
      other: 'preserve',
    };
    writeFileSync(join(root, 'koryphaios.json'), JSON.stringify(shared));
    writeFileSync(join(alpha, 'koryphaios.json'), JSON.stringify({ unrelated: 'alpha only' }));
    const before = readFileSync(join(root, 'koryphaios.json'), 'utf8');
    const beforeAlpha = readFileSync(join(alpha, 'koryphaios.json'), 'utf8');
    const app = new Elysia().onError(errorHandler).use(agentSettingsRoutes);
    const bearer = buildLocalBearerToken(localAuth.createSession());
    const req = (path: string, body?: object, authed = true) =>
      app.handle(
        new Request('http://localhost/api/agent/settings/role-notes' + path, {
          method: body ? 'PUT' : 'GET',
          headers: {
            ...(authed ? { authorization: bearer } : {}),
            'content-type': 'application/json',
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
      );
    const q = (path: string) => '?projectRoot=' + encodeURIComponent(path);
    expect((await req(q(alpha), undefined, false)).status).toBe(401);
    const got = await (await req(q(alpha))).json();
    expect(got.data).toEqual({ projectRoot: canonicalAlpha, notes: legacy, sharedLegacy: true });
    // GET accepts native aliases, but a PUT must use the exact pinned identity.
    if (alpha !== canonicalAlpha) {
      const unpinned = await req('', {
        projectRoot: alpha,
        role: 'manager',
        expected: '',
        content: 'unpinned alias',
      });
      expect(unpinned.status).toBe(409);
      expect(readFileSync(join(alpha, 'koryphaios.json'), 'utf8')).toBe(beforeAlpha);
      expect(readFileSync(join(root, 'koryphaios.json'), 'utf8')).toBe(before);
    }
    const save = await req('', {
      projectRoot: canonicalAlpha,
      role: 'manager',
      expected: '',
      content: 'manager alpha',
    });
    expect(save.status).toBe(200);
    expect((await save.json()).data.notes.manager).toBe('manager alpha');
    expect(
      (
        await req('', {
          projectRoot: canonicalAlpha,
          role: 'manager',
          expected: '',
          content: 'stale',
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await req('', {
          projectRoot: canonicalAlpha,
          role: 'not-a-role',
          expected: '',
          content: 'invalid',
        })
      ).status,
    ).toBe(400);
    const cleared = await req('', {
      projectRoot: canonicalAlpha,
      role: 'critic',
      expected: 'legacy review',
      content: '',
    });
    expect(cleared.status).toBe(200);
    expect((await cleared.json()).data.notes).toMatchObject({
      critic: '',
      review: 'legacy review',
    });
    expect((await (await req(q(beta))).json()).data).toEqual({
      projectRoot: canonicalBeta,
      notes: legacy,
      sharedLegacy: true,
    });
    expect(readFileSync(join(root, 'koryphaios.json'), 'utf8')).toBe(before);
    expect(JSON.parse(readFileSync(join(alpha, 'koryphaios.json'), 'utf8'))).toEqual({
      unrelated: 'alpha only',
      projectRoleGuidance: { manager: 'manager alpha', critic: '' },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
