import { test, expect, afterAll } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const tmp = mkdtempSync(join(tmpdir(), 'kory-autosave-fixture-'));
const a = join(tmp, 'project-A'),
  b = join(tmp, 'project-B'),
  home = join(tmp, 'skills');
for (const p of [a, b, home]) mkdirSync(p);
process.env.KORYPHAIOS_SKILLS_HOME = home;
const { Elysia } = await import('elysia');
const { buildLocalBearerToken } = await import('../../auth/local-route-auth');
const { localAuth } = await import('../../auth/local-auth');
const { errorHandler } = await import('../../middleware/error-handling');
const { agentSettingsRoutes } = await import('./agent-settings');
const { listSkills } = await import('../../kory/skills');
const app = new Elysia().onError(errorHandler).use(agentSettingsRoutes);
const token = buildLocalBearerToken(localAuth.createSession(['*']));
function req(project: string, path: string, method: string, body?: any, auth = token) {
  return app.handle(
    new Request('http://localhost/api/agent/skills' + path, {
      method,
      headers: {
        authorization: auth,
        'content-type': 'application/json',
        'x-koryphaios-project': project,
        'x-koryphaios-session': '',
      },
      body: body ? JSON.stringify(body) : undefined,
    }),
  );
}
const name = 'fixture-autosave';
const create = (project: string) =>
  req(project, '/freeform', 'POST', {
    source: 'project',
    name,
    description: 'Synthetic temporary autosave testing',
    instructions: 'Initial instructions only for this isolated test.',
  });
const save = (project: string, revision: any, body: string, core: string, auth = token) =>
  req(
    project,
    '/' + name + '/draft',
    'PUT',
    {
      source: 'project',
      document: revision.document,
      sourceContent: body,
      coreInstructions: core,
      expectedHash: revision.hash,
    },
    auth,
  );
const find = (project: string) => listSkills(project).filter((s) => s.name === name);
afterAll(() => {
  delete process.env.KORYPHAIOS_SKILLS_HOME;
  rmSync(tmp, { recursive: true, force: true });
});
test('real native route scopes CAS, preserves exact native body, normalizes core, draft never activates', async () => {
  const ra = await create(a),
    rb = await create(b);
  expect(ra.status).toBe(200);
  expect(rb.status).toBe(200);
  const first = (await ra.json()).data,
    second = (await rb.json()).data;
  const r1 = await save(a, first, 'First edit.\n\nExact  spaces.\n', '  Compact core.  ');
  expect(r1.status).toBe(200);
  const saved = (await r1.json()).data;
  expect(saved.state).toBe('draft');
  expect(saved.sourceContent).toBe('First edit.\n\nExact  spaces.\n');
  expect(saved.coreInstructions).toBe('Compact core.');
  expect(saved.hash).not.toBe(first.hash);
  expect(find(a).length).toBe(1);
  expect(find(b)[0].hash).toBe(second.hash);
  const stale = await save(a, first, 'Stale write', 'Stale core');
  expect(stale.status).toBe(409);
  expect(find(a)[0].hash).toBe(saved.hash);
  const r2 = await save(a, saved, 'Second edit.', 'Second core.');
  expect(r2.status).toBe(200);
  const latest = (await r2.json()).data;
  expect(latest.sourceContent).toBe('Second edit.');
  expect(latest.state).toBe('draft');
  expect(find(a).every((s) => s.state === 'draft')).toBe(true);
  const denied = await save(a, latest, 'Unauthorized', 'Unauthorized', 'invalid');
  expect(denied.status).toBe(401);
  expect(find(a)[0].hash).toBe(latest.hash);
  const competing = await Promise.all([
    save(a, latest, 'Race A', 'Core A'),
    save(a, latest, 'Race B', 'Core B'),
  ]);
  expect(competing.map((r) => r.status).sort()).toEqual([200, 409]);
  const winner = (await competing.find((r) => r.status === 200)!.json()).data;
  expect(find(a)[0].hash).toBe(winner.hash);
  expect(['Race A', 'Race B']).toContain(winner.sourceContent);
  expect(find(b)[0].hash).toBe(second.hash);
  const cross = await save(b, winner, 'Foreign draft bytes', 'Foreign core');
  expect(cross.status).toBe(409);
  expect(find(b)[0].hash).toBe(second.hash);
  expect(find(a).every((s) => s.state === 'draft')).toBe(true);
});
