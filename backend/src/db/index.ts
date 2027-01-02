import { drizzle } from 'drizzle-orm/bun-sqlite';
import { Database } from 'bun:sqlite';
import * as schema from './schema';
import { runMigrations } from './migrations';
import { hardenFilePermissions } from '../security/fs-permissions';
import { PROJECT_ROOT } from '../runtime/paths';
import { laneInterval } from '../runtime/lanes';
import { serverLog } from '../logger';
import { ensureDatabaseDirectory, resolveDatabasePath } from './database-path';
import { createDatabaseBackupAsync, recoverCorruptDatabase } from './backup';

// Get database path from env or default to data/ directory.
// Handle both `sqlite://path` (URL form) and `sqlite:path` (test-runner form).
// On Windows, the path after `sqlite:` is a drive path like `C:\Users\...`
// which does not start with `/`, so `sqlite://` won't match — strip any
// `sqlite:` prefix instead.
const dbPath = resolveDatabasePath(PROJECT_ROOT);
// First run (packaged app: cwd = per-user data dir): the data/ folder does not
// exist yet and SQLite refuses to create intermediate directories itself.
// The DB and its WAL/SHM sidecars contain sessions, notes, and billing data —
// tighten the directory to 0o700 so other local users can't list or read them.
// A configured broad or loose parent is rejected here before SQLite can create
// a potentially world-readable database. Startup must fail closed rather than
// mutate /, HOME, a shared temp root, or another user-owned directory.
ensureDatabaseDirectory(dbPath);

// One open path for the live database and for reopenDatabase(): WAL mode for
// concurrent readers, per-connection foreign keys (a migration-time PRAGMA
// does not survive restart), and a 15s busy timeout so concurrent writers
// wait instead of run-ending "database is locked" failures.
//
// WAL is paired with synchronous = NORMAL. The default (FULL) fsyncs every
// commit; every WebSocket event is its own transaction (the ordered event log
// commits one per broadcast, and stream deltas coalesce to ~16 ms), so FULL
// meant an fsync per event on the single event loop. NORMAL is the documented
// WAL pairing: commits stay consistent across process crashes and only the
// last transactions are at risk on power loss.
function openDatabaseAt(path: string): Database {
  const sqlite = new Database(path);
  sqlite.exec('PRAGMA journal_mode = WAL;');
  sqlite.exec('PRAGMA synchronous = NORMAL;');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  sqlite.exec('PRAGMA busy_timeout = 15000;');
  return sqlite;
}

// Open with corruption recovery. A corrupt database (power loss
// mid-checkpoint, disk-full write) must never leave the app permanently
// unstartable: the bad file is quarantined under a `.corrupt-*` name, the
// newest integrity-verified backup is restored, or — with no usable backup —
// a fresh empty database starts while the corrupt original stays on disk.
function openDatabaseWithRecovery(path: string): Database {
  if (path === ':memory:') return openDatabaseAt(path);
  let sqlite: Database | null = null;
  try {
    sqlite = openDatabaseAt(path);
    // quick_check (not integrity_check): this probe runs on every startup so
    // it must stay cheap; the full scan belongs to backup verification.
    const probe = sqlite.query('PRAGMA quick_check').all() as Record<string, unknown>[];
    if (probe.length === 1 && Object.values(probe[0]!)[0] === 'ok') return sqlite;
    throw new Error(
      `quick_check reported: ${probe
        .map((row) => String(Object.values(row)[0]))
        .join('; ')
        .slice(0, 300)}`,
    );
  } catch (openError) {
    // The failed handle must be released before quarantine: an open file
    // cannot be renamed on Windows.
    try {
      sqlite?.close();
    } catch {
      /* already broken */
    }
    sqlite = null;
    serverLog.error(
      { dbPath: path, err: String(openError) },
      'Database corrupt or unreadable — quarantining and attempting recovery',
    );
    const recovery = recoverCorruptDatabase(path);
    if (!recovery.ok) {
      throw new Error(`Database recovery failed: ${recovery.error ?? 'unknown error'}`);
    }
    if (recovery.restoredFrom) {
      serverLog.warn(
        { restoredFrom: recovery.restoredFrom, quarantinedTo: recovery.quarantinedTo },
        'Database restored from backup after corruption',
      );
    } else {
      serverLog.error(
        { dbPath: path, quarantinedTo: recovery.quarantinedTo },
        'NO USABLE DATABASE BACKUP — starting with a fresh empty database; previous data preserved as .corrupt-* for manual recovery',
      );
    }
    // A failure here means the host cannot even create an empty database —
    // that throws and kills startup fast rather than half-initializing.
    return openDatabaseAt(path);
  }
}

// Create bun:sqlite database instance.
// We use a holder object so that `reopenDatabase()` can replace a closed
// Database with a fresh one pointing at the same path — tests that simulate
// persistence failures by calling `getDb().close()` need this to avoid
// breaking all subsequent tests in the same process.
const dbHolder: { sqlite: Database } = {
  sqlite: openDatabaseWithRecovery(dbPath),
};

// SQLite creates the .db file with the process umask (often 0o644 —
// world-readable). The DB holds sessions, notes, and billing rows; tighten
// it to 0o600. WAL/SHM sidecars were created by the open path's PRAGMAs, so
// they are hardened here too.
hardenFilePermissions(dbPath);
hardenFilePermissions(`${dbPath}-wal`);
hardenFilePermissions(`${dbPath}-shm`);

// Create and export drizzle instance
export const db = drizzle(dbHolder.sqlite, { schema });

// A consistent snapshot once a day, contained in its own lane so a failing
// backup can never touch the process. Skipped under test so importing this
// module never writes backups beside a test DATABASE_URL.
if (dbPath !== ':memory:' && process.env.NODE_ENV !== 'test' && !process.env.BUN_TEST) {
  laneInterval('db.periodic-backup', 24 * 60 * 60 * 1000, async () => {
    // The copy spans many event-loop turns, so the live connection must not
    // rewrite the database file underneath it.
    const result = await createDatabaseBackupAsync(dbPath, 'periodic', () => {
      dbHolder.sqlite.exec('PRAGMA wal_autocheckpoint = 0;');
      return () => {
        try {
          dbHolder.sqlite.exec('PRAGMA wal_autocheckpoint = 1000;');
        } catch {
          /* the connection was closed or replaced */
        }
      };
    });
    if (!result.ok) serverLog.warn({ error: result.error }, 'Periodic database backup failed');
  });
}

// Export everything needed for database operations
export * from './schema';

// Backward compatibility for bootstrap layer
export async function initDb() {
  // Migrations can be run here if needed
  await runMigrations(dbHolder.sqlite, dbPath);
  return db;
}

export function getDb() {
  return dbHolder.sqlite;
}

export function getDatabase() {
  return db;
}

/**
 * Reopen the database after a test has closed it. Tests that simulate
 * persistence failures by calling `getDb().close()` must call this in an
 * `afterEach` hook so subsequent tests in the same process don't inherit a
 * closed database. Creates a fresh Database, patches it into the drizzle
 * instance's internal session, and re-runs migrations.
 *
 * @param overridePath - Optional path to use instead of the original. Used by
 *   tests that need to point the shared `db` at a temp file (e.g.
 *   session-store-optimistic-locking.test.ts) without using `mock.module()`,
 *   which is process-wide and cannot be undone by `mock.restore()`.
 */
export async function reopenDatabase(overridePath?: string): Promise<void> {
  const path = overridePath ?? dbPath;
  // The old Database is already closed — create a fresh one.
  const fresh = openDatabaseAt(path);
  // Patch the drizzle instance's internal client and session so all
  // subsequent queries go through the new Database.
  (db as unknown as { $client: Database }).$client = fresh;
  const session = (db as unknown as { session?: { client?: Database } }).session;
  if (session) {
    session.client = fresh;
  }
  // Update the holder so getDb() returns the new Database.
  dbHolder.sqlite = fresh;
  await runMigrations(fresh, path === ':memory:' ? undefined : path);
}
