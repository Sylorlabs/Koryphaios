import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.SESSION_TOKEN_SECRET =
  process.env.SESSION_TOKEN_SECRET ?? 'test_only_not_for_production_aaaaaaaaaa';
const databaseDirectory = mkdtempSync(join(tmpdir(), 'kory-icon-route-db-'));
process.env.DATABASE_URL = 'sqlite://' + join(databaseDirectory, 'source.sqlite');

const { Elysia } = await import('elysia');
const { initDb } = await import('../../db');
const { buildLocalBearerToken } = await import('../../auth/local-route-auth');
const { localAuth } = await import('../../auth/local-auth');
const { errorHandler } = await import('../../middleware/error-handling');
const { notesRoutes } = await import('./notes');
const notesService = await import('../../notes/notes-service');

const app = new Elysia().onError(errorHandler).use(notesRoutes);
const fixtureRoot = realpathSync(mkdtempSync(join(tmpdir(), 'kory-icon-route-projects-')));
const project = join(fixtureRoot, 'project');
const otherProject = join(fixtureRoot, 'other-project');
let authorization = '';

beforeAll(async () => {
  await initDb();
  mkdirSync(project, { recursive: true });
  mkdirSync(otherProject, { recursive: true });
  authorization = buildLocalBearerToken(localAuth.createSession(['*']));
});

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true });
  rmSync(databaseDirectory, { recursive: true, force: true });
});

function request(path: string, init: RequestInit = {}, root = project): Request {
  const headers = new Headers(init.headers);
  headers.set('authorization', authorization);
  headers.set('x-koryphaios-project', root);
  if (init.body) headers.set('content-type', 'application/json');
  return new Request('http://localhost' + path, { ...init, headers });
}

function putIcon(id: string, icon: unknown, root = project): Promise<Response> {
  return app.handle(
    request(
      '/api/notes/' + encodeURIComponent(id) + '/icon',
      { method: 'PUT', body: JSON.stringify({ icon }) },
      root,
    ),
  );
}

describe('note icon routes', () => {
  test('saves an emoji icon on a native note and reads it back', async () => {
    const created = await notesService.createNote(
      { title: 'Alpha', content: 'hi', folderPath: '/', tags: [] },
      project,
    );
    const put = await putIcon(created.id, { kind: 'emoji', value: '🌍' });
    expect(put.status).toBe(200);

    const fetched = await app.handle(request('/api/notes/' + encodeURIComponent(created.id)));
    expect(fetched.status).toBe(200);
    const body = (await fetched.json()) as { data: { icon?: unknown; revision: number } };
    expect(body.data.icon).toEqual({ kind: 'emoji', value: '🌍' });
    expect(body.data.revision).toBe(created.revision);
  });

  test('saves an icon on a project-document note addressed by its encoded id', async () => {
    writeFileSync(join(project, 'Doc.md'), '# Doc\nhello');
    const list = await notesService.listNotes({}, project);
    const doc = list.find((note) => note.title.includes('Doc'));
    expect(doc).toBeDefined();
    expect(doc!.id.startsWith('project-document:')).toBe(true);

    const put = await putIcon(doc!.id, { kind: 'builtin', value: '💡', label: 'Idea' });
    expect(put.status).toBe(200);

    const fetched = await app.handle(request('/api/notes/' + encodeURIComponent(doc!.id)));
    const body = (await fetched.json()) as { data: { icon?: unknown } };
    expect(body.data.icon).toEqual({ kind: 'builtin', value: '💡', label: 'Idea' });
  });

  test('rejects an icon addressed to the wrong project', async () => {
    const created = await notesService.createNote(
      { title: 'Beta', content: 'hi', folderPath: '/', tags: [] },
      project,
    );
    const put = await putIcon(created.id, { kind: 'emoji', value: '🌍' }, otherProject);
    expect(put.status).toBe(404);
    const body = (await put.json()) as { error?: string };
    expect(body.error).toContain('Note not found');
  });

  test('rejects invalid icon payloads', async () => {
    const created = await notesService.createNote(
      { title: 'Gamma', content: 'hi', folderPath: '/', tags: [] },
      project,
    );
    const put = await putIcon(created.id, { kind: 'emoji', value: 'not an emoji' });
    expect(put.status).toBe(400);
  });
});
