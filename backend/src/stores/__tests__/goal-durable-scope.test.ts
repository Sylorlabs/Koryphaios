import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Elysia } from 'elysia';
import { getDb, initDb } from '../../db';
import { GoalStore } from '../goal-store';
import { SessionStore } from '../session-store';
import { CreateGoalTool, EditGoalChecklistTool } from '../../tools/goals';
import { setContext } from '../../context';
import { goalRoutes } from '../../routes/v1/goals';
import { errorHandler } from '../../middleware/error-handling';
import { localAuth } from '../../auth/local-auth';
import { buildLocalBearerToken } from '../../auth/local-route-auth';
import { GoalDriveService } from '../../kory/goal-drive-service';
import { canonicalizePath } from '../../runtime/platform';

const root = canonicalizePath(mkdtempSync(join(tmpdir(), 'goal-scope-')));
let workspace = join(root, 'work');
let otherWorkspace = join(root, 'other');
let projectA = join(workspace, 'a');
let projectB = join(workspace, 'b');
let projectC = join(otherWorkspace, 'c');
const goals = new GoalStore();
const sessions = new SessionStore();
const app = new Elysia().onError(errorHandler).use(goalRoutes);
let token = '',
  a = '',
  a2 = '',
  b = '',
  c = '',
  foreignUser = '',
  global = '';
const broadcast = mock(() => {});
const broadcastToSession = mock(() => {});
const start = mock(async (id: string) => goals.get(id));
const pause = mock(async (id: string) => goals.get(id));
const resume = mock(async (id: string) => goals.get(id));
const stop = mock(async (id: string) => goals.get(id));
beforeAll(async () => {
  await initDb();
  for (const dir of [
    projectA,
    projectB,
    projectC,
    join(workspace, '.koryphaios'),
    join(otherWorkspace, '.koryphaios'),
  ])
    mkdirSync(dir, { recursive: true });
  // Match SessionStore's OS-native path identity. Ordinary realpathSync on
  // Windows can retain an 8.3 spelling even for these existing directories.
  workspace = canonicalizePath(workspace);
  otherWorkspace = canonicalizePath(otherWorkspace);
  projectA = canonicalizePath(projectA);
  projectB = canonicalizePath(projectB);
  projectC = canonicalizePath(projectC);
  for (const dir of [workspace, otherWorkspace])
    writeFileSync(join(dir, '.koryphaios', 'workspace.json'), '{"workspace":true}');
  a = (await sessions.create('local-user', 'A', undefined, projectA)).id;
  a2 = (await sessions.create('local-user', 'A2', undefined, projectA)).id;
  b = (await sessions.create('local-user', 'B', undefined, projectB)).id;
  c = (await sessions.create('local-user', 'C', undefined, projectC)).id;
  foreignUser = (await sessions.create('different-user', 'Foreign principal', undefined, projectA))
    .id;
  global = (await sessions.create('local-user', 'Global')).id;
  // Check durable read-back before manually seeding or testing shared rows.
  expect((await sessions.get(a))?.workingDirectory).toBe(projectA);
  expect((await sessions.get(a2))?.workingDirectory).toBe(projectA);
  expect((await sessions.get(b))?.workingDirectory).toBe(projectB);
  expect((await sessions.get(c))?.workingDirectory).toBe(projectC);
  expect((await sessions.get(foreignUser))?.workingDirectory).toBe(projectA);
  token = buildLocalBearerToken(localAuth.createSession(['*']));
  setContext({
    goals,
    sessions,
    goalDriver: { start, pause, resume, stop },
    wsManager: { broadcast, broadcastToSession },
  } as never);
});
afterAll(() => {
  localAuth.dispose();
  rmSync(root, { recursive: true, force: true });
});
async function request(sessionId: string, method: string, path = '', body?: unknown) {
  const response = await app.handle(
    new Request('http://localhost/api/goals' + path, {
      method,
      headers: {
        authorization: token,
        'x-koryphaios-session': sessionId,
        'content-type': 'application/json',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return { status: response.status, result: (await response.json()) as any };
}
const tool = (
  sessionId: string,
  userId: string,
  instance: CreateGoalTool | EditGoalChecklistTool,
  input: Record<string, unknown>,
) =>
  instance.run({ sessionId, userId, workingDirectory: projectC } as never, {
    id: 'call',
    name: instance.name,
    input,
  });
test('durable create and GET expose only exact Chat, Project, Workspace and principal contexts', async () => {
  const make = async (scope?: string) =>
    (await request(a, 'POST', '', { objective: scope ?? 'private', ...(scope ? { scope } : {}) }))
      .result.data;
  const privateGoal = await make();
  const projectGoal = await make('project');
  const workspaceGoal = await make('workspace');
  expect(privateGoal.scope).toBe('session');
  expect(privateGoal.sessionId).toBe(a);
  expect(projectGoal.projectPath).toBe(projectA);
  expect(workspaceGoal.workspacePath).toBe(workspace);
  expect(workspaceGoal.ownerUserId).toBe('local-user');
  for (const [sid, expected] of [
    [a, [privateGoal.id, projectGoal.id, workspaceGoal.id]],
    [a2, [projectGoal.id, workspaceGoal.id]],
    [b, [workspaceGoal.id]],
    [c, []],
    [global, []],
  ] as const) {
    const list = await request(sid, 'GET');
    expect(list.status).toBe(200);
    expect(list.result.data.map((g: any) => g.id).sort()).toEqual([...expected].sort());
  }
  expect((await request(foreignUser, 'GET')).status).toBe(404);
  expect((await request(a2, 'POST', '', { objective: 'forged', sessionId: a })).status).toBe(400);
  expect(
    (await request(global, 'POST', '', { objective: 'unowned', scope: 'workspace' })).status,
  ).toBe(400);
  const deny = '/' + privateGoal.id;
  for (const [method, path, body] of [
    ['PATCH', deny, { objective: 'foreign' }],
    ['PATCH', deny + '/checklist', { items: [{ title: 'foreign' }] }],
    ['POST', deny + '/drive', { sessionId: a2, provider: 'provider', model: 'model' }],
    ['POST', deny + '/pause', {}],
    ['POST', deny + '/resume', {}],
    ['POST', deny + '/stop', {}],
    ['POST', deny + '/finalize', {}],
    [
      'POST',
      deny + '/checklist/' + privateGoal.checklist[0].id + '/complete',
      { kind: 'check', value: 'wrong' },
    ],
    ['DELETE', deny, undefined],
  ] as const)
    expect((await request(a2, method, path, body)).status).toBe(404);
  expect(start).not.toHaveBeenCalled();
  expect(pause).not.toHaveBeenCalled();
  expect(resume).not.toHaveBeenCalled();
  expect(stop).not.toHaveBeenCalled();
  expect(
    (await request(a2, 'PATCH', '/' + projectGoal.id, { objective: 'same project' })).status,
  ).toBe(200);
  expect(
    (await request(b, 'PATCH', '/' + workspaceGoal.id, { objective: 'same workspace' })).status,
  ).toBe(200);
  expect((await request(c, 'DELETE', '/' + workspaceGoal.id)).status).toBe(404);
  expect(
    broadcast.mock.calls.every(
      (args: any[]) => JSON.stringify(args[0]?.payload) === '{"refresh":true}',
    ),
  ).toBe(true);
  expect(
    broadcastToSession.mock.calls.some(
      (args: any[]) => args[0] === a && args[1].payload.goal?.id === privateGoal.id,
    ),
  ).toBe(true);
});
test('agent goal defaults to its chat; same-project different principal and foreign IDs are refused', async () => {
  const privateResult = await tool(a, 'local-user', new CreateGoalTool(), {
    objective: 'agent private',
  });
  expect(privateResult.isError).toBe(false);
  const privateGoal = (await goals.list()).find((g) => g.objective === 'agent private')!;
  expect(privateGoal.scope).toBe('session');
  expect(privateGoal.sessionId).toBe(a);
  const project = await tool(a, 'local-user', new CreateGoalTool(), {
    objective: 'agent project',
    scope: 'project',
  });
  expect(project.isError).toBe(false);
  const projectGoal = (await goals.list()).find((g) => g.objective === 'agent project')!;
  expect(projectGoal.projectPath).toBe(projectA);
  const edit = { goalId: projectGoal.id, items: [{ title: 'changed' }] };
  expect(
    (await tool(foreignUser, 'different-user', new EditGoalChecklistTool(), edit)).isError,
  ).toBe(true);
  expect((await tool(b, 'local-user', new EditGoalChecklistTool(), edit)).isError).toBe(true);
  expect((await tool(a2, 'local-user', new EditGoalChecklistTool(), edit)).isError).toBe(false);
  expect(
    (
      await tool(a2, 'local-user', new EditGoalChecklistTool(), {
        goalId: privateGoal.id,
        items: [{ title: 'wrong' }],
      })
    ).isError,
  ).toBe(true);
});
test('ownerless legacy workspace remains durable but cannot be read, started or recovered', async () => {
  getDb().exec(
    "INSERT INTO goals (id,objective,scope,priority,sort_order,status,checklist,linked_session_ids,activity,execution,active_duration_ms,created_at,updated_at) VALUES ('legacy-goal','Unknown scope','workspace',0,0,'running','[]','[]','[]','" +
      JSON.stringify({
        sessionId: a,
        provider: 'provider',
        model: 'model',
        attemptId: 'old',
        attemptStartedAt: 1,
      }).replaceAll("'", "''") +
      "',0,1,1)",
  );
  expect((await goals.get('legacy-goal'))?.objective).toBe('Unknown scope');
  expect((await goals.get('legacy-goal'))?.status).toBe('blocked');
  expect((await request(a, 'PATCH', '/legacy-goal', { objective: 'wrong' })).status).toBe(404);
  const processTask = mock(async () => {
    throw new Error('must never call a provider');
  });
  const driver = new GoalDriveService(
    goals,
    sessions,
    {
      hasActiveSessionExecution: () => false,
      tryAcquireSessionMutationBarrier: () => ({ release: () => {} }),
      processTask,
    } as never,
    { broadcast, broadcastToSession } as never,
  );
  await expect(
    driver.start('legacy-goal', { sessionId: a, provider: 'provider', model: 'model' }),
  ).rejects.toThrow();
  await driver.recover();
  expect(processTask).not.toHaveBeenCalled();
});
