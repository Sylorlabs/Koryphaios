import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initDb } from '../db';
import { SessionStore } from '../stores/session-store';
import { ensurePlanNote, syncPlanNote } from '../kory/plan-mode';
import {
  getNote,
  createNote,
  getContextNotes,
  getNotesCatalog,
  getNoteByTitle,
  listNotes,
} from './notes-service';
import { withAgentPlanNotes } from './plan-note-access';
import { noteTools } from '../tools/notes';
import { getNotesContext, getNotesCatalogPrompt } from '../memory/unified-memory';
const root = realpathSync(mkdtempSync(join(tmpdir(), 'plan-note-privacy-')));
const store = new SessionStore();
beforeAll(async () => {
  await initDb();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
test('plan note body/catalog is chat-owned, sibling and side child cannot read it; ordinary notes stay shared', async () => {
  const parent = await store.create('local-user', 'parent', undefined, root);
  const sibling = await store.create('local-user', 'sibling', undefined, root);
  const child = await store.create('local-user', 'side child', parent.id, root);
  const outsider = await store.create('foreign-user', 'other principal', undefined, root);
  const plan = await ensurePlanNote(parent.id, 'Parent plan objective', root);
  await syncPlanNote(parent.id, 'Parent plan objective', 'private parent content', root);
  await store.update(parent.id, { planNoteId: plan.id });
  const orphan = await ensurePlanNote('orphan-plan', 'Orphan plan secret', root);
  const shared = await createNote(
    { title: 'Shared user note', content: 'shared note body', includeInContext: true },
    root,
  );
  expect((await getNote(orphan.id, root))?.id).toBe(orphan.id);
  const scoped = (id: string | undefined, userId = 'local-user') =>
    withAgentPlanNotes(id, userId, async () => ({
      list: await listNotes({}, root),
      context: await getContextNotes(root),
      direct: await getNote(plan.id, root),
      title: await getNoteByTitle(plan.title, root),
      catalog: await getNotesCatalog(root),
    }));
  const own = await scoped(parent.id);
  expect(own.direct?.content).toContain('private parent content');
  expect(own.context.some((n) => n.id === plan.id)).toBe(true);
  expect(own.list.some((n) => n.id === shared.id)).toBe(true);
  expect(own.catalog.some((n) => n.id === plan.id)).toBe(true);
  expect(await getNotesContext(2000, root, parent.id)).toContain('private parent content');
  expect(await getNotesContext(2000, root, child.id)).not.toContain('private parent content');
  expect(await getNotesContext(2000, root, child.id)).toContain('shared note body');
  expect(await getNotesCatalogPrompt(150, undefined, root, parent.id)).toContain(plan.id);
  expect(await getNotesCatalogPrompt(150, undefined, root, sibling.id)).not.toContain(plan.id);
  for (const id of [sibling.id, child.id, outsider.id, undefined]) {
    const other = await scoped(id);
    expect(other.direct).toBeNull();
    expect(other.title).toBeNull();
    for (const list of [other.list, other.context, other.catalog]) {
      expect(list.some((n) => n.id === plan.id || n.id === orphan.id)).toBe(false);
    }
    expect(other.list.some((n) => n.id === shared.id)).toBe(true);
  }
  const read = noteTools.find((t) => t.name === 'read_note')!;
  const call = { name: read.name, id: 'read', input: { id: plan.id } };
  expect((await read.run({ sessionId: child.id, workingDirectory: root }, call)).isError).toBe(
    true,
  );
  expect((await read.run({ sessionId: parent.id, workingDirectory: root }, call)).output).toContain(
    'private parent content',
  );
  const recall = noteTools.find((t) => t.name === 'recall_notes')!;
  expect(
    (
      await recall.run(
        { sessionId: sibling.id, workingDirectory: root },
        { name: recall.name, id: 'recall', input: { ids: [plan.id] } },
      )
    ).output,
  ).not.toContain('private parent content');
});
