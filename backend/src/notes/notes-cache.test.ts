import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initDb } from '../db';
import { readNotesVersion } from './notes-cache';
import * as notes from './notes-service';

const vault = mkdtempSync(join(tmpdir(), 'notes-cache-'));

beforeAll(async () => {
  await initDb();
  mkdirSync(join(vault, 'docs'));
  writeFileSync(join(vault, 'docs', 'a.md'), '# A\n');
  writeFileSync(join(vault, 'docs', 'b.md'), '# B\n');
  await notes.syncProjectDocuments(vault);
});
afterAll(() => rmSync(vault, { recursive: true, force: true }));

describe('notes list cache', () => {
  test('an unchanged vault keeps its version and sends an empty delta', async () => {
    const full = await notes.listNotesPayload(vault);
    expect(full.delta).toBe(false);
    expect(JSON.parse(full.data)).toHaveLength(2);
    await notes.syncProjectDocuments(vault);
    expect(readNotesVersion().token).toBe(full.version);
    const next = await notes.listNotesPayload(vault, full.version);
    expect(next).toMatchObject({ delta: true, data: '[]', removedIds: [] });
  });

  test('only changed and removed notes travel', async () => {
    const full = await notes.listNotesPayload(vault);
    const created = await notes.createNote({ title: 'Fresh' }, vault);
    unlinkSync(join(vault, 'docs', 'b.md'));
    await notes.syncProjectDocuments(vault);

    const delta = await notes.listNotesPayload(vault, full.version);
    expect(delta.delta).toBe(true);
    expect(JSON.parse(delta.data).map((note: { id: string }) => note.id)).toEqual([created.id]);
    expect(delta.removedIds).toHaveLength(1);
    const rebuilt = await notes.listNotesPayload(vault);
    expect(JSON.parse(rebuilt.data)).toHaveLength(2);
  });

  test('a token from another process gets the full list', async () => {
    const result = await notes.listNotesPayload(vault, 'someoneelse.1');
    expect(result.delta).toBe(false);
  });

  test('a changed file is re-indexed', async () => {
    const before = readNotesVersion().revision;
    writeFileSync(join(vault, 'docs', 'a.md'), '# A\n\nlonger body now\n');
    await notes.syncProjectDocuments(vault);
    expect(readNotesVersion().revision).toBeGreaterThan(before);
  });
});
