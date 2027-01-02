import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Elysia } from 'elysia';
import { getDb, initDb } from '../../db';
import { ChecklistStore } from '../checklist-store';
import { SessionStore } from '../session-store';
import { checklistTools } from '../../tools/checklists';
import { setContext } from '../../context';
import { checklistRoutes } from '../../routes/v1/checklists';
import { errorHandler } from '../../middleware/error-handling';
import { localAuth } from '../../auth/local-auth';
import { buildLocalBearerToken } from '../../auth/local-route-auth';
import { canonicalizePath } from '../../runtime/platform';

const root = canonicalizePath(mkdtempSync(join(tmpdir(), 'checklist-scope-')));
let workspace = join(root, 'workspace');
let otherWorkspace = join(root, 'other');
let projectA = join(workspace, 'project-a');
let projectB = join(workspace, 'project-b');
let projectC = join(otherWorkspace, 'project-c');
const store = new ChecklistStore();
const sessions = new SessionStore();
const app = new Elysia().onError(errorHandler).use(checklistRoutes);
let token = '';
let a = '',
  a2 = '',
  b = '',
  c = '',
  global = '',
  otherUserSamePath = '',
  symlinkMarker = '';
const broadcast = mock(() => {});
const broadcastToSession = mock(() => {});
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
  global = (await sessions.create('local-user', 'Global')).id;
  otherUserSamePath = (
    await sessions.create('different-user', 'Other principal', undefined, projectA)
  ).id;
  if (process.platform !== 'win32') {
    const aliasRoot = join(root, 'alias-workspace');
    const aliasProject = join(aliasRoot, 'project');
    mkdirSync(aliasProject, { recursive: true });
    symlinkSync(join(workspace, '.koryphaios'), join(aliasRoot, '.koryphaios'));
    symlinkMarker = (await sessions.create('local-user', 'Symlink marker', undefined, aliasProject))
      .id;
  }
  // Check durable read-back before manually seeding or testing shared rows.
  expect((await sessions.get(a))?.workingDirectory).toBe(projectA);
  expect((await sessions.get(a2))?.workingDirectory).toBe(projectA);
  expect((await sessions.get(b))?.workingDirectory).toBe(projectB);
  expect((await sessions.get(c))?.workingDirectory).toBe(projectC);
  expect((await sessions.get(otherUserSamePath))?.workingDirectory).toBe(projectA);
  token = buildLocalBearerToken(localAuth.createSession(['*']));
  setContext({
    checklists: store,
    sessions,
    wsManager: { broadcast, broadcastToSession },
  } as never);
});
afterAll(() => {
  localAuth.dispose();
  rmSync(root, { recursive: true, force: true });
});
const tool = (
  sessionId: string,
  name: string,
  input: Record<string, unknown>,
  userId = 'local-user',
) =>
  checklistTools
    .find((x) => x.name === name)!
    .run({ sessionId, userId, workingDirectory: projectC } as never, { id: 'call', name, input });
async function request(sessionId: string, method: string, path = '', body?: unknown) {
  const response = await app.handle(
    new Request('http://localhost/api/checklists' + path, {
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
test('durable default and explicit sharing distinguish chat, project, workspace and ownerless legacy rows', async () => {
  const make = async (scope?: string) =>
    (await request(a, 'POST', '', { title: scope ?? 'private', ...(scope ? { scope } : {}) }))
      .result.data;
  const privateRow = await make();
  const projectRow = await make('project');
  const workspaceRow = await make('workspace');
  expect(privateRow.scope).toBe('session');
  expect(privateRow.sessionId).toBe(a);
  expect(projectRow.projectPath).toBe(projectA);
  expect(workspaceRow.workspacePath).toBe(workspace);
  // Old unowned workspace data is preserved but never silently shared.
  getDb().exec(
    "INSERT INTO checklists (id,title,scope,items,activity,created_at,updated_at) VALUES ('legacy','Legacy','workspace','[]','[]',1,1)",
  );
  expect((await store.get('legacy'))?.title).toBe('Legacy');
  for (const [sid, expected] of [
    [a, [privateRow.id, projectRow.id, workspaceRow.id]],
    [a2, [projectRow.id, workspaceRow.id]],
    [b, [workspaceRow.id]],
    [c, []],
    [global, []],
  ] as const) {
    const list = await request(sid, 'GET');
    expect(list.status).toBe(200);
    expect(list.result.data.map((row: any) => row.id).sort()).toEqual([...expected].sort());
    expect((await request(sid, 'GET', '/legacy')).status).toBe(404);
  }
  expect((await request(c, 'POST', '', { title: 'forged', sessionId: a })).status).toBe(400);
  expect((await request(global, 'POST', '', { title: 'unowned', scope: 'workspace' })).status).toBe(
    400,
  );
  expect((await request(a2, 'GET', '/' + privateRow.id)).status).toBe(404);
  expect((await request(b, 'PATCH', '/' + projectRow.id, { title: 'foreign change' })).status).toBe(
    404,
  );
  expect((await request(c, 'DELETE', '/' + workspaceRow.id)).status).toBe(404);
  const foreign = '/' + privateRow.id;
  expect(
    (await request(a2, 'PATCH', foreign + '/items', { items: [{ title: 'wrong' }] })).status,
  ).toBe(404);
  expect(
    (await request(a2, 'POST', foreign + '/items', { items: ['wrong'], sessionId: a })).status,
  ).toBe(404);
  expect(
    (await request(a2, 'PATCH', foreign + '/items/' + 'missing', { status: 'done', sessionId: a }))
      .status,
  ).toBe(404);
  expect(
    broadcast.mock.calls.every(
      (args: any[]) => JSON.stringify(args[0]?.payload) === '{"refresh":true}',
    ),
  ).toBe(true);
  expect(
    broadcastToSession.mock.calls.some(
      (args: any[]) => args[0] === a && args[1].payload.checklist?.id === privateRow.id,
    ),
  ).toBe(true);

  expect(
    (await request(a2, 'POST', '/' + projectRow.id + '/items', { items: ['shared'] })).status,
  ).toBe(200);
  expect(
    (await request(b, 'POST', '/' + workspaceRow.id + '/items', { items: ['shared workspace'] }))
      .status,
  ).toBe(200);
});
test('agent tools cannot read or change foreign IDs, but legitimate shared scopes allow edits', async () => {
  const privateRow = await store.create({
    ownerUserId: 'local-user',
    title: 'private tool',
    sessionId: a,
    items: ['only'],
  });
  const projectRow = await store.create({
    ownerUserId: 'local-user',
    title: 'project tool',
    scope: 'project',
    projectPath: projectA,
    items: ['shared'],
  });
  const workspaceRow = await store.create({
    ownerUserId: 'local-user',
    title: 'workspace tool',
    scope: 'workspace',
    workspacePath: workspace,
    items: ['shared'],
  });
  const item = privateRow.items[0]!.id;
  for (const [name, input] of [
    ['read_checklist', { id: privateRow.id }],
    ['update_checklist', { id: privateRow.id, title: 'foreign edit' }],
    ['add_checklist_item', { id: privateRow.id, items: ['foreign'] }],
    ['check_checklist_item', { id: privateRow.id, itemId: item, status: 'done' }],
    ['delete_checklist', { id: privateRow.id }],
  ] as const)
    expect((await tool(a2, name, input)).isError).toBe(true);
  expect((await store.get(privateRow.id))?.items[0]?.status).toBe('pending');
  expect((await tool(b, 'read_checklist', { id: projectRow.id })).isError).toBe(true);
  expect((await tool(a2, 'read_checklist', { id: projectRow.id })).isError).toBe(false);
  expect(
    (await tool(b, 'add_checklist_item', { id: workspaceRow.id, items: ['legitimate'] })).isError,
  ).toBe(false);
  expect(
    (await tool(c, 'update_checklist', { id: workspaceRow.id, title: 'wrong workspace' })).isError,
  ).toBe(true);
  // The tool context's workingDirectory was deliberately project C; durable
  // session binding, not mutable execution cwd, determines created ownership.
  const created = await tool(a, 'create_checklist', { title: 'agent project', scope: 'project' });
  expect(created.isError).toBe(false);
  expect((await store.list()).find((x) => x.title === 'agent project')?.projectPath).toBe(projectA);
});

test('same canonical project/workspace does not confer another principal’s records or a symlinked marker', async () => {
  const project = await store.create({
    ownerUserId: 'local-user',
    title: 'Owned project',
    scope: 'project',
    projectPath: projectA,
  });
  const shared = await store.create({
    ownerUserId: 'local-user',
    title: 'Owned workspace',
    scope: 'workspace',
    workspacePath: workspace,
  });
  // Prove these exact manually seeded rows are visible to their rightful
  // owner before testing denial to a different principal at the same path.
  expect((await tool(a, 'read_checklist', { id: project.id })).isError).toBe(false);
  expect((await tool(a, 'read_checklist', { id: shared.id })).isError).toBe(false);
  expect((await tool(b, 'read_checklist', { id: shared.id })).isError).toBe(false);
  expect(
    (await tool(otherUserSamePath, 'read_checklist', { id: project.id }, 'different-user')).isError,
  ).toBe(true);
  expect(
    (await tool(otherUserSamePath, 'read_checklist', { id: shared.id }, 'different-user')).isError,
  ).toBe(true);
  const created = await tool(
    otherUserSamePath,
    'create_checklist',
    { title: 'Foreign owner same project', scope: 'project' },
    'different-user',
  );
  expect(created.isError).toBe(false);
  const foreign = (await store.list()).find((row) => row.title === 'Foreign owner same project')!;
  expect(foreign.ownerUserId).toBe('different-user');
  expect((await tool(a, 'read_checklist', { id: foreign.id })).isError).toBe(true);
  expect((await request(otherUserSamePath, 'GET')).status).toBe(404);
  if (symlinkMarker)
    expect(
      (await request(symlinkMarker, 'POST', '', { title: 'Alias shared', scope: 'workspace' }))
        .status,
    ).toBe(400);
  getDb().exec(
    "INSERT INTO checklists (id,title,scope,project_path,items,activity,created_at,updated_at) VALUES ('old-project','Unknown owner','project','" +
      projectA.replaceAll("'", "''") +
      "','[]','[]',1,1)",
  );
  expect((await store.get('old-project'))?.title).toBe('Unknown owner');
  expect((await request(a, 'GET', '/old-project')).status).toBe(404);
});
