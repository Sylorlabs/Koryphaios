// Revision-tracked caching for Notes, so a large vault is only re-read when it
// actually changed.
//
// SQLite triggers own the revision: no write path can forget to invalidate,
// including ones added later. `note_change_log` keeps the last revision that
// touched each note, which lets a client ask for only what changed. And
// `note_file_state` remembers which file version each project document was
// indexed from, so a restart does not re-read the whole vault.

import type { Database } from 'bun:sqlite';
import { randomBytes } from 'node:crypto';
import { getDb } from '../db';

/** Distinguishes this process's revisions from any earlier database state
 *  (a restored backup can rewind the stored counter). */
const BOOT_ID = randomBytes(6).toString('hex');

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS note_cache_revision (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    revision INTEGER NOT NULL
  );
  INSERT OR IGNORE INTO note_cache_revision(id, revision) VALUES (1, 0);
  CREATE TABLE IF NOT EXISTS note_change_log (
    note_id TEXT PRIMARY KEY,
    revision INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_note_change_log_revision ON note_change_log(revision);
  CREATE TABLE IF NOT EXISTS note_file_state (
    note_id TEXT PRIMARY KEY,
    mtime_ms REAL NOT NULL,
    size INTEGER NOT NULL,
    note_revision INTEGER NOT NULL
  );
`;

const BUMP = 'UPDATE note_cache_revision SET revision = revision + 1 WHERE id = 1;';
const log = (row: 'NEW' | 'OLD') => `
  INSERT INTO note_change_log(note_id, revision)
  VALUES (${row}.id, (SELECT revision FROM note_cache_revision WHERE id = 1))
  ON CONFLICT(note_id) DO UPDATE SET revision = excluded.revision;`;

function triggerSql(): string {
  const statements = [
    `CREATE TRIGGER IF NOT EXISTS note_cache_insert AFTER INSERT ON notes BEGIN ${BUMP} ${log('NEW')} END;`,
    `CREATE TRIGGER IF NOT EXISTS note_cache_update AFTER UPDATE ON notes BEGIN ${BUMP} ${log('OLD')} ${log('NEW')} END;`,
    `CREATE TRIGGER IF NOT EXISTS note_cache_delete AFTER DELETE ON notes BEGIN ${BUMP} ${log('OLD')}
       DELETE FROM note_file_state WHERE note_id = OLD.id; END;`,
  ];
  // Link changes alter graph and catalog link counts but no list row.
  for (const table of ['note_links', 'note_relationships']) {
    for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
      statements.push(
        `CREATE TRIGGER IF NOT EXISTS note_cache_${table}_${event.toLowerCase()} AFTER ${event} ON ${table} BEGIN ${BUMP} END;`,
      );
    }
  }
  return statements.join('\n');
}

const prepared = new WeakSet<Database>();

function cacheDb(): Database {
  const sqlite = getDb();
  if (!prepared.has(sqlite)) {
    sqlite.exec(SCHEMA);
    sqlite.exec(triggerSql());
    prepared.add(sqlite);
    derived.clear();
  }
  return sqlite;
}

// ── Versions ────────────────────────────────────────────────────────────────

export interface NotesVersion {
  token: string;
  revision: number;
}

export function readNotesVersion(): NotesVersion {
  const row = cacheDb()
    .query<{ revision: number }, []>('SELECT revision FROM note_cache_revision WHERE id = 1')
    .get();
  const revision = row?.revision ?? 0;
  return { token: `${BOOT_ID}.${revision}`, revision };
}

/** The revision a client token refers to, or null when it is not from this process. */
export function revisionFromToken(token: string | undefined): number | null {
  if (!token) return null;
  const [boot, revision] = token.split('.');
  const parsed = Number(revision);
  if (boot !== BOOT_ID || !Number.isSafeInteger(parsed) || parsed < 0) return null;
  return parsed <= readNotesVersion().revision ? parsed : null;
}

/** Ids of notes touched after `revision`, or null when there are more than `limit`. */
export function noteIdsChangedSince(revision: number, limit: number): string[] | null {
  const rows = cacheDb()
    .query<{ note_id: string }, [number, number]>(
      'SELECT note_id FROM note_change_log WHERE revision > ? LIMIT ?',
    )
    .all(revision, limit + 1);
  return rows.length > limit ? null : rows.map((row) => row.note_id);
}

// ── Derived values ──────────────────────────────────────────────────────────

const MAX_DERIVED_ENTRIES = 24;
const derived = new Map<string, { token: string; value: Promise<unknown> }>();

/**
 * Compute once per notes revision. Concurrent callers share one computation.
 * The value is tagged with the revision read before computing, so a write that
 * lands mid-computation makes the next caller recompute.
 */
export function cachedByRevision<T>(
  key: string,
  compute: (version: NotesVersion) => Promise<T>,
): Promise<T> {
  const version = readNotesVersion();
  const hit = derived.get(key);
  if (hit?.token === version.token) return hit.value as Promise<T>;
  const value = compute(version);
  derived.delete(key);
  derived.set(key, { token: version.token, value });
  if (derived.size > MAX_DERIVED_ENTRIES) derived.delete(derived.keys().next().value!);
  value.catch(() => {
    if (derived.get(key)?.value === value) derived.delete(key);
  });
  return value;
}

export function resetNotesCacheForTests(): void {
  derived.clear();
}

const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/** `JSON.stringify(rows.map(map))` in slices, yielding between them. */
export async function stringifyInSlices<T>(
  rows: readonly T[],
  map: (row: T) => unknown,
  sliceSize = 1_000,
): Promise<string> {
  const parts: string[] = [];
  for (let start = 0; start < rows.length; start += sliceSize) {
    if (start > 0) await yieldToLoop();
    const json = JSON.stringify(rows.slice(start, start + sliceSize).map(map));
    parts.push(json.slice(1, -1));
  }
  return `[${parts.filter(Boolean).join(',')}]`;
}

// ── Indexed file versions ───────────────────────────────────────────────────

export interface IndexedFileState {
  mtimeMs: number;
  size: number;
  noteRevision: number;
}

export function loadIndexedFileStates(idPrefix: string): Map<string, IndexedFileState> {
  const rows = cacheDb()
    .query<{ note_id: string; mtime_ms: number; size: number; note_revision: number }, [string]>(
      'SELECT note_id, mtime_ms, size, note_revision FROM note_file_state WHERE note_id >= ?1 AND note_id < ?1 || char(1114111)',
    )
    .all(idPrefix);
  return new Map(
    rows.map((row) => [
      row.note_id,
      { mtimeMs: row.mtime_ms, size: row.size, noteRevision: row.note_revision },
    ]),
  );
}

/** Record the file version each note now reflects. Notes that no longer exist are skipped. */
export async function saveIndexedFileStates(
  states: Array<{ id: string; mtimeMs: number; size: number }>,
): Promise<void> {
  const sqlite = cacheDb();
  const upsert = sqlite.query<unknown, [number, number, string]>(
    `INSERT OR REPLACE INTO note_file_state(note_id, mtime_ms, size, note_revision)
     SELECT id, ?1, ?2, revision FROM notes WHERE id = ?3`,
  );
  const write = sqlite.transaction((batch: typeof states) => {
    for (const state of batch) upsert.run(state.mtimeMs, state.size, state.id);
  });
  for (let start = 0; start < states.length; start += 500) {
    if (start > 0) await yieldToLoop();
    write(states.slice(start, start + 500));
  }
}
