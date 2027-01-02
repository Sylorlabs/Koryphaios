import { expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { db, initDb, sessions } from '../../db';
import { localAuth } from '../../auth/local-auth';
import { buildLocalBearerToken } from '../../auth/local-route-auth';
import { errorHandler } from '../../middleware/error-handling';
import { memoryRoutes } from './memory';
import { registerWorkspaceRoot } from '../../memory/unified-memory';

test('local memory routes pin workspace owner, project and durable session ownership without migrating legacy bytes', async () => {
  await initDb();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'kory-memory-route-')));
  const a = join(root, 'Alpha');
  const b = join(root, 'Beta');
  mkdirSync(a);
  mkdirSync(b);
  const sessionId = 'memory-fixture-alpha';
  try {
    mkdirSync(join(root, '.koryphaios'));
    writeFileSync(join(root, '.koryphaios/workspace.json'), JSON.stringify({ workspace: true }));
    mkdirSync(join(root, '.koryphaios/memory'));
    writeFileSync(join(root, '.koryphaios/memory/project.md'), 'WORKSPACE_LEGACY');
    writeFileSync(join(root, '.koryphaios/preferences.md'), 'WORKFLOW_LEGACY');
    writeFileSync(join(root, '.koryphaios/memory/legacy-topic.md'), 'LEGACY_EXTRA');
    mkdirSync(join(root, '.koryphaios/sessions', sessionId), { recursive: true });
    writeFileSync(join(root, '.koryphaios/sessions', sessionId, 'memory.md'), 'SESSION_LEGACY');
    await db.insert(sessions).values({
      id: sessionId,
      title: 'Synthetic memory session',
      workingDirectory: a,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const auth = buildLocalBearerToken(localAuth.createSession(['*']));
    const app = new Elysia().onError(errorHandler).use(memoryRoutes);
    const call = (
      project: string,
      path: string,
      body?: object,
      owner?: string,
      authenticated = true,
    ) =>
      app.handle(
        new Request('http://localhost/api/memory' + path, {
          method: body ? 'PUT' : 'GET',
          headers: {
            'x-koryphaios-project': project,
            'content-type': 'application/json',
            ...(authenticated ? { authorization: auth } : {}),
            ...(owner ? { 'x-koryphaios-workspace-owner': owner } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
      );
    expect((await call(a, '/workspace', undefined, undefined, false)).status).toBe(401);
    const ws = await (await call(a, '/workspace')).json();
    expect(ws.data.content).toBe('WORKSPACE_LEGACY');
    expect(ws.scope.kind).toBe('workspace');
    expect(ws.inheritedDocuments).toEqual(['legacy-topic.md']);
    expect(
      (
        await (
          await call(b, '/workspace/documents/legacy-topic.md', undefined, ws.scope.owner)
        ).json()
      ).data.content,
    ).toBe('LEGACY_EXTRA');
    expect((await call(b, '/workspace/documents/legacy-topic.md', undefined, 'wrong')).status).toBe(
      400,
    );
    expect(
      (
        await call(
          a,
          '/workspace',
          { content: 'bad owner', expectedRevision: ws.data.revision },
          'bad',
        )
      ).status,
    ).toBe(400);
    expect(
      (await call(a, '/project', { content: 'ALPHA_ONLY', expectedRevision: null })).status,
    ).toBe(200);
    expect((await (await call(b, '/project')).json()).data.exists).toBe(false);
    expect(
      (
        await call(a, '/workflow-preferences/project', {
          content: 'ALPHA_PREF',
          expectedRevision: null,
        })
      ).status,
    ).toBe(200);
    expect((await (await call(b, '/workflow-preferences/project')).json()).data.exists).toBe(false);
    expect((await (await call(b, '/workflow-preferences/workspace')).json()).data.content).toBe(
      'WORKFLOW_LEGACY',
    );
    expect((await (await call(a, '/sessions/' + sessionId)).json()).data.content).toBe(
      'SESSION_LEGACY',
    );
    expect((await call(b, '/sessions/' + sessionId)).status).toBe(400);
    expect((await call(b, '/context?sessionId=' + sessionId)).status).toBe(400);
    const ctx = await (await call(a, '/context?sessionId=' + sessionId)).json();
    expect(ctx.data.formatted).toContain('LEGACY_EXTRA');
    expect(ctx.data.formatted).toContain('ALPHA_ONLY');
    expect(ctx.data.formatted).toContain('SESSION_LEGACY');
    expect(ctx.data.context.workspace.path).toBe('workspace');
    expect(readFileSync(join(root, '.koryphaios/memory/project.md'), 'utf8')).toBe(
      'WORKSPACE_LEGACY',
    );
    expect(readFileSync(join(root, '.koryphaios/preferences.md'), 'utf8')).toBe('WORKFLOW_LEGACY');
    expect(
      (
        await call(
          a,
          '/workspace',
          { content: 'UPDATED_WORKSPACE', expectedRevision: ws.data.revision },
          ws.scope.owner,
        )
      ).status,
    ).toBe(200);
    expect((await (await call(b, '/workspace')).json()).data.content).toBe('UPDATED_WORKSPACE');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
