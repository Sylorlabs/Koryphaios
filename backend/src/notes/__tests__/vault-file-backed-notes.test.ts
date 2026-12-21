import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';

setDefaultTimeout(60000);

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nanoid } from 'nanoid';
import { getDb, initDb } from '../../db';
import { ConflictError } from '../../errors/types';
import {
  createNote,
  getNote,
  listNotes,
  listTrashedNotes,
  restoreNote,
  searchNotes,
  syncProjectDocuments,
  trashNote,
  updateNote,
} from '../notes-service';
import { projectDocumentId, vaultNoteSourcePath } from '../note-document';
import { resolveProjectIdentity } from '../../runtime/request-project';

let fixtureRoot = '';
let project = '';

function storedRow(id: string) {
  return (
    getDb()
      .query<{ content: string; source_path: string | null }, [string]>(
        'SELECT content, source_path FROM notes WHERE id = ?',
      )
      .get(id) ?? null
  );
}

beforeAll(async () => {
  await initDb();
  fixtureRoot = mkdtempSync(join(tmpdir(), 'kory-vault-file-backed-'));
  project = join(fixtureRoot, 'project');
  mkdirSync(project, { recursive: true });
});

afterAll(() => {
  if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
});

describe('file-backed vault notes', () => {
  test('create writes the body to notes/<folder>/<Title>.md and empties the DB column', async () => {
    const note = await createNote(
      { title: 'My Finding', content: '# Finding\n\nbody text\n', folderPath: '/Findings' },
      project,
    );
    const expectedPath = 'notes/Findings/My Finding.md';
    expect(note.sourcePath).toBe(expectedPath);
    expect(note.vaultFile).toBe(true);
    expect(readFileSync(join(project, expectedPath), 'utf8')).toBe('# Finding\n\nbody text\n');
    const row = storedRow(note.id);
    expect(row?.content).toBe('');
    expect(row?.source_path).toBe(expectedPath);
    expect((await getNote(note.id, project))?.content).toContain('body text');
    expect((await searchNotes('body text', 10, project)).map((n) => n.id)).toContain(note.id);
  });

  test('duplicate titles in one folder get collision suffixes, not overwrites', async () => {
    const first = await createNote({ title: 'Twin', content: 'first body' }, project);
    const second = await createNote({ title: 'Twin', content: 'second body' }, project);
    expect(first.sourcePath).toBe('notes/Twin.md');
    expect(second.sourcePath).toBe('notes/Twin (2).md');
    expect((await getNote(first.id, project))?.content).toBe('first body');
    expect((await getNote(second.id, project))?.content).toBe('second body');
  });

  test('unsafe title characters are sanitized in the filename only', async () => {
    const note = await createNote({ title: 'A/B: C?', content: 'sanitized' }, project);
    expect(note.title).toBe('A/B: C?');
    expect(note.sourcePath).toBe(vaultNoteSourcePath('/', 'A/B: C?', 'markdown'));
    expect(existsSync(join(project, note.sourcePath!))).toBe(true);
    expect((await getNote(note.id, project))?.content).toBe('sanitized');
  });

  test('html notes get .html vault files', async () => {
    const note = await createNote(
      { title: 'Html Note', content: '<p>hi</p>', format: 'html' },
      project,
    );
    expect(note.sourcePath).toBe('notes/Html Note.html');
    expect(readFileSync(join(project, 'notes/Html Note.html'), 'utf8')).toBe('<p>hi</p>');
  });

  test('content updates write through to the vault file', async () => {
    const note = await createNote({ title: 'Editable', content: 'v1' }, project);
    await updateNote(note.id, { content: 'v2 body' }, project);
    expect(readFileSync(join(project, 'notes/Editable.md'), 'utf8')).toBe('v2 body');
    expect(storedRow(note.id)?.content).toBe('');
  });

  test('external edits win over a stale in-app save', async () => {
    const note = await createNote({ title: 'External', content: 'original' }, project);
    const opened = await getNote(note.id, project);
    writeFileSync(join(project, 'notes/External.md'), 'edited outside\n');
    await expect(
      updateNote(note.id, { content: 'stale save', expectedRevision: opened!.revision }, project),
    ).rejects.toBeInstanceOf(ConflictError);
    expect((await getNote(note.id, project))?.content).toBe('edited outside\n');
  });

  test('rename and folder move relocate the vault file with the note', async () => {
    const note = await createNote(
      { title: 'Movable', content: 'keep me', folderPath: '/Inbox' },
      project,
    );
    await updateNote(note.id, { title: 'Relocated' }, project);
    expect(existsSync(join(project, 'notes/Inbox/Movable.md'))).toBe(false);
    expect(readFileSync(join(project, 'notes/Inbox/Relocated.md'), 'utf8')).toBe('keep me');
    await updateNote(note.id, { folderPath: '/Archive/2026' }, project);
    const moved = await getNote(note.id, project);
    expect(moved?.title).toBe('Relocated');
    expect(moved?.folderPath).toBe('/Archive/2026');
    expect(moved?.sourcePath).toBe('notes/Archive/2026/Relocated.md');
    expect(readFileSync(join(project, 'notes/Archive/2026/Relocated.md'), 'utf8')).toBe('keep me');
  });

  test('trashing a vault note keeps its file and sync does not resurrect or duplicate it', async () => {
    const note = await createNote({ title: 'Trashable', content: 'trash body' }, project);
    await trashNote(note.id, project);
    expect(existsSync(join(project, 'notes/Trashable.md'))).toBe(true);
    await syncProjectDocuments(project);
    expect(await getNote(note.id, project)).toBeNull();
    expect((await listTrashedNotes(project)).map((n) => n.id)).toContain(note.id);
    const projectDocId = projectDocumentId(project, 'notes/Trashable.md');
    expect(storedRow(projectDocId)).toBeNull();
    expect(
      (await listNotes(undefined, project)).filter((n) => n.title === 'Trashable'),
    ).toHaveLength(0);
  });

  test('an externally deleted vault file trashes the note and restore recreates the file', async () => {
    const note = await createNote({ title: 'Vanishing', content: 'recoverable body' }, project);
    unlinkSync(join(project, 'notes/Vanishing.md'));
    await syncProjectDocuments(project);
    expect(await getNote(note.id, project)).toBeNull();
    const trashed = (await listTrashedNotes(project)).find((n) => n.id === note.id);
    expect(trashed?.trashReason).toBe('source_removed');
    await restoreNote(note.id, project);
    expect(readFileSync(join(project, 'notes/Vanishing.md'), 'utf8')).toBe('recoverable body');
    expect((await getNote(note.id, project))?.content).toBe('recoverable body');
  });

  test('legacy DB-native notes are backfilled to files by sync', async () => {
    const id = nanoid();
    getDb()
      .prepare(
        `INSERT INTO notes (id, title, content, folder_path, tags, revision, format, project_root, created_at, updated_at)
         VALUES (?, ?, ?, '/Legacy', '[]', 1, 'markdown', ?, 1, 1)`,
      )
      .run(id, 'Legacy Note', 'legacy body\n', resolveProjectIdentity(project));
    await syncProjectDocuments(project);
    const row = storedRow(id);
    expect(row?.source_path).toBe('notes/Legacy/Legacy Note.md');
    expect(row?.content).toBe('');
    expect(readFileSync(join(project, 'notes/Legacy/Legacy Note.md'), 'utf8')).toBe(
      'legacy body\n',
    );
    expect((await getNote(id, project))?.content).toBe('legacy body\n');
  });

  test('a hand-written file under notes/ still indexes as a project document', async () => {
    mkdirSync(join(project, 'notes'), { recursive: true });
    writeFileSync(join(project, 'notes/manual.md'), '# Manual\n');
    await syncProjectDocuments(project);
    const id = projectDocumentId(project, 'notes/manual.md');
    expect((await getNote(id, project))?.title).toBe('manual');
  });
});
