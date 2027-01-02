import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Elysia } from 'elysia';
import { initDb } from '../../db';
import { SessionStore } from '../../stores/session-store';
import { forkSessionAtMessage } from '../../services/session-fork-service';
import { MessageStore } from '../../stores/message-store';
import { localAuth } from '../../auth/local-auth';
import { buildLocalBearerToken } from '../../auth/local-route-auth';
import { setContext } from '../../context';
import { errorHandler } from '../../middleware/error-handling';
import { sessionRoutes } from './sessions';
import { createUserCredentialsService } from '../../services';

const app = new Elysia().onError(errorHandler).use(sessionRoutes);
const sessions = new SessionStore();
let auth = '';
let id = '';
const notices: unknown[] = [];
beforeAll(async () => {
  await initDb();
  auth = buildLocalBearerToken(localAuth.createSession(['*']));
  id = (await sessions.create('local-user', 'Composer fixture')).id;
  await sessions.update(id, { agentOverrides: { permissionMode: 'ask' } });
  // Synthetic isolated credential. It never leaves the in-memory fixture.
  await createUserCredentialsService().createCredential({
    userId: 'local-user',
    provider: 'openai',
    value: 'test-only-not-a-real-key',
    type: 'apiKey',
    metadata: { accountId: 'literal-test-account', label: 'Test account', source: 'saved' },
  });
  setContext({
    sessions,
    wsManager: { broadcastEphemeral: (message: unknown) => notices.push(message) },
    providers: { getConfigs: () => ({}) },
  } as never);
});
afterAll(() => localAuth.dispose());

function patch(selection: unknown, expectedRevision: number, authorized = true) {
  return app.handle(
    new Request(`http://localhost/api/sessions/${id}/composer-controls`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        ...(authorized ? { authorization: auth } : {}),
      },
      body: JSON.stringify({ expectedRevision, selection }),
    }),
  );
}

test('route requires local auth, validates account ownership, rejects stale revisions and cannot change permission', async () => {
  const selection = {
    provider: 'openai',
    model: 'test-model',
    accountId: 'literal-test-account',
    reasoningLevel: 'high',
  };
  expect((await patch(selection, 0, false)).status).toBe(401);
  expect((await patch({ ...selection, provider: 'deepseek' }, 0)).status).toBeGreaterThanOrEqual(
    400,
  );
  const result = await patch(selection, 0);
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({
    ok: true,
    data: { composerControls: { ...selection, revision: 1 } },
  });
  expect((await patch({ ...selection, reasoningLevel: 'stale' }, 0)).status).toBe(409);
  expect((await patch({ ...selection, permissionMode: 'yolo' }, 1)).status).toBeGreaterThanOrEqual(
    400,
  );
  expect((await sessions.get(id))?.agentOverrides?.permissionMode).toBe('ask');
  expect(notices).toHaveLength(1);
});

test('saving temporary side chat preserves its identity, copied controls and history', async () => {
  const parent = await sessions.get(id);
  const child = forkSessionAtMessage({ sourceSessionId: id, sideChat: true }).session;
  expect(child.temporarySideChat).toBe(true);
  expect(child.composerControls).toEqual(parent?.composerControls);
  await new MessageStore().add(child.id, {
    id: 'temporary-side-only',
    sessionId: child.id,
    role: 'user',
    content: 'side progress',
    createdAt: Date.now(),
  });
  const endpoint = `http://localhost/api/sessions/${child.id}/save-side-chat`;
  expect((await app.handle(new Request(endpoint, { method: 'POST' }))).status).toBe(401);
  const res = await app.handle(
    new Request(endpoint, { method: 'POST', headers: { authorization: auth } }),
  );
  expect(res.status).toBe(200);
  const saved = (await res.json()).data;
  expect(saved.id).toBe(child.id);
  expect(saved.temporarySideChat).toBeUndefined();
  expect(saved.forkedFromSessionId).toBe(id);
  expect(saved.composerControls).toEqual(child.composerControls);
  expect((await new MessageStore().getAll(child.id)).map((message) => message.content)).toContain(
    'side progress',
  );
  const again = await app.handle(
    new Request(endpoint, { method: 'POST', headers: { authorization: auth } }),
  );
  expect((await again.json()).data.version).toBe(saved.version);
});
