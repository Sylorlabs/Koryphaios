import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Elysia } from 'elysia';
import { initDb } from '../../db';
import { SessionStore } from '../../stores/session-store';
import { GoalStore } from '../../stores/goal-store';
import { setContext } from '../../context';
import { localAuth } from '../../auth/local-auth';
import { buildLocalBearerToken } from '../../auth/local-route-auth';
import { errorHandler } from '../../middleware/error-handling';
import { workflowRoutes } from './workflows';
import {
  createWorkflowDraft,
  activateWorkflowDraft,
  listWorkflowDefinitions,
  startWorkflow,
} from '../../kory/workflows';
import { workflowContext } from '../../runtime/workflow-scope';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kory-workflow-route-')));
const oldHome = process.env.KORYPHAIOS_WORKFLOWS_HOME;
process.env.KORYPHAIOS_WORKFLOWS_HOME = join(dir, 'private');
const sessions = new SessionStore(),
  goals = new GoalStore();
const app = new Elysia()
  .onError(errorHandler)
  .use(new Elysia({ prefix: '/api/agent' }).use(workflowRoutes));
let auth: string, a: string, b: string, c: string, d: string, foreign: string, project: string;
beforeAll(async () => {
  await initDb();
  setContext({ sessions, goals } as never);
  auth = buildLocalBearerToken(localAuth.createSession(['*']));
  const ws = join(dir, 'ws');
  project = join(ws, 'a');
  for (const p of [project, join(ws, 'b'), join(dir, 'other'), join(ws, '.koryphaios')])
    mkdirSync(p, { recursive: true });
  writeFileSync(join(ws, '.koryphaios', 'workspace.json'), JSON.stringify({ workspace: true }));
  const chat = async (path: string, user = 'local-user') =>
    (await sessions.create(user, 'Workflow test', undefined, path)).id;
  a = await chat(project);
  b = await chat(project);
  c = await chat(join(ws, 'b'));
  d = await chat(join(dir, 'other'));
  foreign = await chat(project, 'foreign-user');
});
afterAll(() => {
  if (oldHome === undefined) delete process.env.KORYPHAIOS_WORKFLOWS_HOME;
  else process.env.KORYPHAIOS_WORKFLOWS_HOME = oldHome;
  rmSync(dir, { recursive: true, force: true });
});
async function call(session: string, path = '', body?: unknown) {
  const r = await app.handle(
    new Request('http://localhost/api/agent/workflows' + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        authorization: auth,
        'content-type': 'application/json',
        'x-koryphaios-session': session,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return { status: r.status, data: ((await r.json()) as any).data };
}
test('authenticated chat/project/workspace workflows, forged recipient/goal and legacy data fail closed', async () => {
  const legacy = join(project, '.koryphaios', 'workflows');
  mkdirSync(legacy, { recursive: true });
  const legacyFile = join(legacy, 'runs.json');
  writeFileSync(legacyFile, '[{"id":"legacy-ownerless"}]');
  const run = (await call(a, '/start', { sessionId: a, task: 'private' })).data;
  expect(run.scope).toBe('session');
  expect((await call(a, '/' + run.id)).status).toBe(200);
  for (const chat of [b, c, d, foreign]) {
    expect((await call(chat, '/' + run.id)).status).toBe(404);
    expect((await call(chat, '/' + run.id + '/advance', { evidence: 'x' })).status).toBe(404);
    expect((await call(chat, '/' + run.id + '/stop', {})).status).toBe(404);
  }
  expect((await call(a, '/start', { sessionId: b, task: 'forged' })).status).toBe(400);
  expect(
    (await call(a, '/start', { sessionId: a, task: 'forged goal', goalId: 'missing' })).status,
  ).toBe(400);
  const p = (await call(a, '/start', { sessionId: a, task: 'project', scope: 'project' })).data;
  const w = (await call(a, '/start', { sessionId: a, task: 'workspace', scope: 'workspace' })).data;
  expect((await call(b, '/' + p.id)).status).toBe(200);
  expect((await call(c, '/' + p.id)).status).toBe(404);
  expect((await call(c, '/' + w.id)).status).toBe(200);
  expect((await call(d, '/' + w.id)).status).toBe(404);
  expect((await call(foreign, '/' + w.id)).status).toBe(404);
  expect((await call(b, '/' + p.id + '/advance', { evidence: 'verified' })).status).toBe(200);
  expect((await call(c, '/' + w.id + '/stop', {})).status).toBe(200);
  expect((await call(a, '/legacy-ownerless')).status).toBe(404);
  expect(readFileSync(legacyFile, 'utf8')).toBe('[{"id":"legacy-ownerless"}]');
});
test('custom templates stay private by default; explicit scoped activation cannot be broadened by a run', async () => {
  const A = await workflowContext(a),
    B = await workflowContext(b);
  const input = {
    name: 'Custom scope test',
    description: 'Review twice',
    goalId: 'missing',
    goalItemId: 'item',
    stages: [
      { label: 'Inspect', description: 'Inspect source' },
      { label: 'Verify', description: 'Verify result' },
    ],
  };
  const draft = createWorkflowDraft(A, input);
  expect((await call(b, '/drafts/' + draft.id + '/activate', {})).status).toBe(404);
  expect((await call(a, '/drafts/' + draft.id + '/activate', {})).status).toBe(400);
  activateWorkflowDraft(A, draft.id);
  const def = listWorkflowDefinitions(A).find((x) => x.name === input.name)!;
  expect(listWorkflowDefinitions(B).some((x) => x.id === def.id)).toBe(false);
  expect(() =>
    startWorkflow(A, {
      sessionId: a,
      task: 'broaden',
      requestedBy: 'human',
      scope: 'project',
      workflowId: def.id,
    }),
  ).toThrow('broader run');
  expect(
    (await call(b, '/start', { sessionId: b, task: 'private template', workflowId: def.id }))
      .status,
  ).toBe(404);
  const shared = createWorkflowDraft(A, { ...input, name: 'Shared template' });
  activateWorkflowDraft(A, shared.id, 'project');
  expect(listWorkflowDefinitions(B).some((x) => x.name === 'Shared template')).toBe(true);
});
