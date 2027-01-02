import { expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localAuth } from '../../auth/local-auth';
import { buildLocalBearerToken } from '../../auth/local-route-auth';
import { errorHandler } from '../../middleware/error-handling';
import { agentSettingsRoutes } from './agent-settings';
import {
  decideToolPermission,
  resolveToolPermissionPolicy,
  toolTierSnapshot,
  previewToolTier,
} from '@koryphaios/shared';
import { loadAgentSettings } from '../../agent-settings';

test('single-tier user mutation retains legacy Blocks, other saved tiers and settings, rejects stale/foreign owner', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'tool-permission-owner-')));
  try {
    const a = join(root, 'Alpha');
    const b = join(root, 'Beta');
    const unicode = join(root, '日本');
    mkdirSync(a);
    mkdirSync(b);
    mkdirSync(unicode);
    writeFileSync(
      join(unicode, 'koryphaios.json'),
      JSON.stringify({ agentSettings: { permissionMode: 'ask' } }),
    );
    writeFileSync(
      join(a, 'koryphaios.json'),
      JSON.stringify({
        agentSettings: {
          permissionMode: 'guarded',
          toolBlocklist: ['write_file', 'manage_context'],
          toolAllowlist: ['read_file'],
          toolPermissionsByTier: {
            custom: { allow: ['grep'], block: ['delete_file'], ask: ['ls'] },
          },
        },
        fixture: 'unrelated',
      }),
    );
    const app = new Elysia().onError(errorHandler).use(agentSettingsRoutes);
    const auth = buildLocalBearerToken(localAuth.createSession());
    const get = (path: string) =>
      app.handle(
        new Request('http://localhost/api/agent/settings', {
          headers: { authorization: auth, 'x-koryphaios-project': path },
        }),
      );
    const put = (body: object, authenticated = true) =>
      app.handle(
        new Request('http://localhost/api/agent/settings/tool-permission', {
          method: 'PUT',
          headers: {
            ...(authenticated ? { authorization: auth } : {}),
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        }),
      );
    const scopedAuthorization = buildLocalBearerToken(
      localAuth.createSession(['mcp:synthetic:worker']),
    );
    const scoped = (path: string, method: 'PUT' | 'POST', body: object) =>
      app.handle(
        new Request('http://localhost/api/agent' + path, {
          method,
          headers: {
            authorization: scopedAuthorization,
            'content-type': 'application/json',
            'x-koryphaios-project': a,
          },
          body: JSON.stringify(body),
        }),
      );
    const explicitProject = await (
      await app.handle(
        new Request(
          'http://localhost/api/agent/settings?projectRoot=' + encodeURIComponent(unicode),
          { headers: { authorization: auth, 'x-koryphaios-project': a } },
        ),
      )
    ).json();
    expect(explicitProject.data.permissionMode).toBe('ask');
    const first = (await (await get(a)).json()).data;
    const beta = (await (await get(b)).json()).data;
    const expected = toolTierSnapshot(first, 'guarded');
    const request = {
      projectRoot: a,
      owner: first.toolPermissionOwner.id,
      tier: 'guarded',
      expected,
      operation: 'set',
      tool: 'grep',
      choice: 'ask',
    };
    const deniedScopedPermission = await scoped('/settings/tool-permission', 'PUT', request);
    expect(deniedScopedPermission.status).toBe(403);
    expect(await deniedScopedPermission.json()).toEqual({
      ok: false,
      error: 'Owner authorization required',
    });
    expect((await scoped('/settings', 'PUT', { permissionMode: 'yolo' })).status).toBe(403);
    const deniedScopedReset = await scoped('/settings/reset', 'POST', {});
    expect(deniedScopedReset.status).toBe(403);
    expect(await deniedScopedReset.json()).toEqual({
      ok: false,
      error: 'Owner authorization required',
    });
    expect((await scoped('/settings', 'PUT', { reasoningExpandedByDefault: false })).status).toBe(
      200,
    );
    expect(loadAgentSettings(a).reasoningExpandedByDefault).toBe(false);
    expect(loadAgentSettings(a).permissionMode).toBe('guarded');
    const ownerPut = (body: object) =>
      app.handle(
        new Request('http://localhost/api/agent/settings', {
          method: 'PUT',
          headers: {
            authorization: auth,
            'x-koryphaios-project': a,
            'content-type': 'application/json',
          },
          body: JSON.stringify(body),
        }),
      );
    expect((await ownerPut({ permissionMode: 'yolo', toolPermissionOwner: 'stale' })).status).toBe(
      409,
    );
    expect(
      (
        await ownerPut({
          permissionMode: 'guarded',
          toolPermissionOwner: first.toolPermissionOwner.id,
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await ownerPut({
          projectRoot: unicode,
          permissionMode: 'edits',
          toolPermissionOwner: explicitProject.data.toolPermissionOwner.id,
        })
      ).status,
    ).toBe(200);
    expect(loadAgentSettings(unicode).permissionMode).toBe('edits');
    expect(loadAgentSettings(a).permissionMode).toBe('guarded');

    const deniedAnonymousPermission = await put(request, false);
    expect(deniedAnonymousPermission.status).toBe(401);
    expect(await deniedAnonymousPermission.json()).toEqual({ ok: false, error: 'Unauthorized' });
    expect((await put({ ...request, projectRoot: b })).status).toBe(409);
    expect((await put(request)).status).toBe(200);
    const updated = loadAgentSettings(a);
    expect(updated.toolPermissionsByTier?.guarded).toEqual({
      allow: ['read_file'],
      block: ['write_file', 'manage_context'],
      ask: ['grep'],
    });
    expect(updated.toolPermissionsByTier?.custom).toEqual({
      allow: ['grep'],
      block: ['delete_file'],
      ask: ['ls'],
    });
    expect(updated.toolBlocklist).toEqual(['write_file', 'manage_context']);
    expect(updated.toolAllowlist).toEqual(['read_file']);
    expect(updated.permissionMode).toBe('guarded');
    expect(decideToolPermission(resolveToolPermissionPolicy(updated), 'write_file').action).toBe(
      'deny',
    );
    expect(
      decideToolPermission(resolveToolPermissionPolicy(updated), 'manage_context').action,
    ).toBe('deny');
    expect(decideToolPermission(resolveToolPermissionPolicy(updated), 'grep').action).toBe('ask');
    expect(previewToolTier(updated, 'guarded', 'grep').effective).toBe('ask');
    expect((await put({ ...request, tool: 'ls' })).status).toBe(409);
    expect(
      (
        await put({
          ...request,
          tier: 'custom',
          expected: toolTierSnapshot(updated, 'custom'),
          tool: 'ls',
          choice: 'block',
        })
      ).status,
    ).toBe(200);
    const second = loadAgentSettings(a);
    expect(second.toolPermissionsByTier?.guarded).toEqual(updated.toolPermissionsByTier?.guarded!);
    expect(second.toolBlocklist).toEqual(updated.toolBlocklist);
    expect(second.toolPermissionsByTier?.custom?.block).toEqual(['delete_file', 'ls']);
    expect(
      (await put({ ...request, operation: 'reset', expected: toolTierSnapshot(second, 'guarded') }))
        .status,
    ).toBe(200);
    const third = loadAgentSettings(a);
    expect(third.toolPermissionsByTier?.guarded).toBeUndefined();
    expect(third.toolPermissionsByTier?.custom).toEqual(second.toolPermissionsByTier?.custom!);
    expect(decideToolPermission(resolveToolPermissionPolicy(third), 'write_file').action).toBe(
      'deny',
    );
    expect(JSON.parse(readFileSync(join(a, 'koryphaios.json'), 'utf8')).fixture).toBe('unrelated');
    expect(loadAgentSettings(b).toolPermissionsByTier).toEqual(beta.toolPermissionsByTier);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
