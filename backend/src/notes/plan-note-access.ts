import { AsyncLocalStorage } from 'node:async_hooks';
import { eq, sql } from 'drizzle-orm';
import { db, sessions } from '../db';

type PlanAccess = { noteId?: string };
const access = new AsyncLocalStorage<PlanAccess>();

/** Only the host-owned durable session's planNoteId confers plan access.
 * Agent-controlled tags/title are not an ownership grant. Ownerless plans
 * stay on disk but do not enter another chat's automatic context or tools. */
export async function withAgentPlanNotes<T>(
  sessionId: string | undefined,
  userId: string | undefined,
  task: () => Promise<T>,
): Promise<T> {
  let noteId: string | undefined;
  if (sessionId) {
    try {
      const row = await db.query.sessions.findFirst({ where: eq(sessions.id, sessionId) });
      if (row && !row.archivedAt && (row.userId ?? 'local-user') === (userId ?? 'local-user')) {
        const value = JSON.parse(row.metadata ?? '{}').planNoteId;
        if (typeof value === 'string' && value) noteId = value;
      }
    } catch {
      /* no ownership proof: private plans stay hidden */
    }
  }
  return access.run({ noteId }, task);
}
export function planAccessCacheKey(): string {
  const scope = access.getStore();
  return scope ? ':plan-owner:' + (scope.noteId ?? 'none') : '';
}
/** Alias is selected exclusively by implementation, never supplied by the model. */
export function planNoteCondition(alias: 'notes' | 'f' | 't' = 'notes') {
  const scope = access.getStore();
  if (!scope) return undefined; // ordinary human Notes API and trusted plan maintenance
  const id = sql.raw(alias + '.id'),
    tags = sql.raw(alias + '.tags');
  const title = sql.raw(alias + '.title'),
    folder = sql.raw(alias + '.folder_path');
  return sql`(${id} = ${scope.noteId ?? ''} OR (
    NOT EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(${tags}) THEN ${tags} ELSE '[]' END)
      WHERE value='kory-plan')
    AND NOT (${folder}='/Plans' AND ${title} LIKE 'Plan %')
  ))`;
}
export function planNoteVisible(row: {
  id: string;
  title: string;
  folderPath?: string | null;
  tags?: string | null | string[];
}): boolean {
  const scope = access.getStore();
  if (!scope || scope.noteId === row.id) return true;
  let tags: unknown = row.tags;
  if (typeof tags === 'string') {
    try {
      tags = JSON.parse(tags);
    } catch {
      tags = [];
    }
  }
  return (
    !(Array.isArray(tags) && tags.includes('kory-plan')) &&
    !(row.folderPath === '/Plans' && /^Plan /i.test(row.title))
  );
}
