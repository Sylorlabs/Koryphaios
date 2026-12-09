// Database backups, integrity checks, and corruption recovery.
//
// The entire app state (sessions, transcripts, notes, billing) lives in one
// SQLite file; these primitives are the only protection against losing it to
// a bad migration, a power loss mid-checkpoint, or disk corruption. Every
// function here is total: missing files, permission failures, and full disks
// return result objects instead of throwing, because a backup or recovery
// path that can throw turns a recoverable degradation into a startup crash.

import { Database } from 'bun:sqlite';
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { copyFile, readdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { serverLog } from '../logger';

const MAX_RETAINED_BACKUPS = 10;
const SIDECAR_SUFFIXES = ['-wal', '-shm'] as const;

let backupSequence = 0;

export interface BackupResult {
  ok: boolean;
  path?: string;
  error?: string;
}

export interface RecoveryResult {
  ok: boolean;
  /** Set when a backup was copied back over the live path. */
  restoredFrom?: string;
  /** Where the corrupt original was preserved. */
  quarantinedTo?: string;
  /** True when no usable backup existed and the path was cleared for a new empty database. */
  freshStart?: boolean;
  error?: string;
}

function timestampStamp(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

export function backupsDirectory(dbPath: string): string {
  return join(dirname(dbPath), 'backups');
}

function backupFileName(reason: string): string {
  const safeReason = reason.replace(/[^a-z0-9-]+/gi, '-').toLowerCase() || 'manual';
  // The monotonic sequence keeps names unique within a process even when two
  // backups land inside the same millisecond, and lexicographic order still
  // sorts newest-last because the timestamp leads.
  return `kory-${safeReason}-${timestampStamp()}-${(backupSequence++).toString(36)}.db`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

/**
 * Take a consistent snapshot of the database into `<db-dir>/backups/`.
 *
 * A TRUNCATE checkpoint is attempted first so the `.db` copy alone is a
 * complete snapshot; if the checkpoint cannot run (locked handle, foreign
 * file) the `-wal`/`-shm` sidecars are copied alongside so the snapshot stays
 * consistent anyway. Never throws.
 */
export function createDatabaseBackup(dbPath: string, reason: string): BackupResult {
  try {
    if (dbPath === ':memory:') {
      return { ok: false, error: 'cannot back up an in-memory database' };
    }
    const dir = backupsDirectory(dbPath);
    mkdirSync(dir, { recursive: true });

    let checkpoint: Database | null = null;
    try {
      checkpoint = new Database(dbPath);
      checkpoint.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch (error) {
      serverLog.warn(
        { dbPath, err: errorMessage(error) },
        'WAL checkpoint before backup failed — copying sidecars for consistency',
      );
    } finally {
      try {
        checkpoint?.close();
      } catch {
        /* already broken */
      }
    }

    const backupPath = join(dir, backupFileName(reason));
    copyFileSync(dbPath, backupPath);
    for (const suffix of SIDECAR_SUFFIXES) {
      const sidecar = `${dbPath}${suffix}`;
      if (existsSync(sidecar)) copyFileSync(sidecar, `${backupPath}${suffix}`);
    }

    pruneBackups(dir);
    return { ok: true, path: backupPath };
  } catch (error) {
    serverLog.warn({ dbPath, reason, err: errorMessage(error) }, 'Database backup failed');
    return { ok: false, error: errorMessage(error) };
  }
}

/**
 * The same snapshot as `createDatabaseBackup`, with the file copies off the
 * event loop. Copying a 200 MB database synchronously blocked every request
 * for the length of the copy.
 *
 * `holdCheckpoints` must stop the live connection from checkpointing until the
 * returned function is called. With checkpoints held the main database file is
 * not rewritten, so a copy made over several event-loop turns is still a
 * consistent snapshot (the WAL sidecar, copied afterwards, carries every later
 * commit).
 */
export async function createDatabaseBackupAsync(
  dbPath: string,
  reason: string,
  holdCheckpoints: () => () => void,
): Promise<BackupResult> {
  try {
    if (dbPath === ':memory:') {
      return { ok: false, error: 'cannot back up an in-memory database' };
    }
    const dir = backupsDirectory(dbPath);
    mkdirSync(dir, { recursive: true });
    const release = holdCheckpoints();
    try {
      let checkpoint: Database | null = null;
      try {
        checkpoint = new Database(dbPath);
        checkpoint.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } catch (error) {
        serverLog.warn(
          { dbPath, err: errorMessage(error) },
          'WAL checkpoint before backup failed — copying sidecars for consistency',
        );
      } finally {
        try {
          checkpoint?.close();
        } catch {
          /* already broken */
        }
      }
      const backupPath = join(dir, backupFileName(reason));
      await copyFile(dbPath, backupPath);
      for (const suffix of SIDECAR_SUFFIXES) {
        const sidecar = `${dbPath}${suffix}`;
        if (existsSync(sidecar)) await copyFile(sidecar, `${backupPath}${suffix}`);
      }
      await pruneBackupsAsync(dir);
      return { ok: true, path: backupPath };
    } finally {
      release();
    }
  } catch (error) {
    serverLog.warn({ dbPath, reason, err: errorMessage(error) }, 'Database backup failed');
    return { ok: false, error: errorMessage(error) };
  }
}

async function pruneBackupsAsync(dir: string): Promise<void> {
  try {
    const backups = (await readdir(dir))
      .filter((name) => name.startsWith('kory-') && name.endsWith('.db'))
      .sort()
      .reverse();
    for (const stale of backups.slice(MAX_RETAINED_BACKUPS)) {
      for (const suffix of ['', ...SIDECAR_SUFFIXES]) {
        await rm(join(dir, stale + suffix), { force: true });
      }
    }
  } catch (error) {
    serverLog.warn({ dir, err: errorMessage(error) }, 'Database backup pruning failed');
  }
}

/** Keep the newest MAX_RETAINED_BACKUPS snapshots; pruning never throws. */
function pruneBackups(dir: string): void {
  try {
    const backups = readdirSync(dir)
      .filter((name) => name.startsWith('kory-') && name.endsWith('.db'))
      .sort()
      .reverse();
    for (const stale of backups.slice(MAX_RETAINED_BACKUPS)) {
      for (const suffix of ['', ...SIDECAR_SUFFIXES]) {
        rmSync(join(dir, stale + suffix), { force: true });
      }
    }
  } catch (error) {
    serverLog.warn({ dir, err: errorMessage(error) }, 'Database backup pruning failed');
  }
}

/** Backup files for this database, newest first. Empty when none exist. */
export function listDatabaseBackups(dbPath: string): string[] {
  try {
    const dir = backupsDirectory(dbPath);
    return readdirSync(dir)
      .filter((name) => name.startsWith('kory-') && name.endsWith('.db'))
      .sort()
      .reverse()
      .map((name) => join(dir, name));
  } catch {
    return [];
  }
}

/**
 * Run PRAGMA integrity_check on a database file. Never throws.
 *
 * integrity_check rather than quick_check: the answer gates whether a backup
 * is trusted to replace the live database, so the deeper scan is worth its
 * cost on these small local files. A readonly open is tried first so
 * verification never checkpoints or mutates a backup; a readonly open can
 * legitimately fail on a WAL database whose `-shm` was pruned, so a normal
 * open is retried before declaring corruption.
 */
export function verifyDatabaseIntegrity(dbPath: string): { ok: boolean; error?: string } {
  let lastError = 'integrity check did not run';
  for (const readonly of [true, false]) {
    let probe: Database | null = null;
    try {
      probe = readonly ? new Database(dbPath, { readonly: true }) : new Database(dbPath);
      const rows = probe.query('PRAGMA integrity_check').all() as Record<string, unknown>[];
      const messages = rows.map((row) => String(Object.values(row)[0]));
      if (messages.length === 1 && messages[0] === 'ok') return { ok: true };
      return {
        ok: false,
        error: messages.join('; ').slice(0, 500) || 'integrity_check returned no rows',
      };
    } catch (error) {
      lastError = errorMessage(error);
    } finally {
      try {
        probe?.close();
      } catch {
        /* probe already broken */
      }
    }
  }
  return { ok: false, error: lastError };
}

/**
 * Copy a backup over the live database path. Stale `-wal`/`-shm` sidecars of
 * the target are removed first so a corrupt WAL is never replayed over a good
 * backup; sidecars captured with the backup are restored with it. Never throws.
 */
export function restoreDatabaseBackup(backupPath: string, dbPath: string): BackupResult {
  try {
    for (const suffix of SIDECAR_SUFFIXES) rmSync(`${dbPath}${suffix}`, { force: true });
    copyFileSync(backupPath, dbPath);
    for (const suffix of SIDECAR_SUFFIXES) {
      const sidecar = `${backupPath}${suffix}`;
      if (existsSync(sidecar)) copyFileSync(sidecar, `${dbPath}${suffix}`);
    }
    return { ok: true, path: dbPath };
  } catch (error) {
    serverLog.warn(
      { backupPath, dbPath, err: errorMessage(error) },
      'Database restore from backup failed',
    );
    return { ok: false, error: errorMessage(error) };
  }
}

/**
 * Rename the database and any `-wal`/`-shm` sidecars to `<name>.corrupt-*` so
 * corrupt data is preserved for manual recovery instead of silently deleted.
 * Never throws.
 */
export function quarantineCorruptDatabase(dbPath: string): BackupResult {
  try {
    const suffix = `.corrupt-${timestampStamp()}-${(backupSequence++).toString(36)}`;
    let quarantined: string | undefined;
    for (const extension of ['', ...SIDECAR_SUFFIXES]) {
      const source = `${dbPath}${extension}`;
      if (!existsSync(source)) continue;
      const target = `${source}${suffix}`;
      renameSync(source, target);
      if (extension === '') quarantined = target;
    }
    return { ok: true, path: quarantined };
  } catch (error) {
    serverLog.warn({ dbPath, err: errorMessage(error) }, 'Corrupt database quarantine failed');
    return { ok: false, error: errorMessage(error) };
  }
}

/** The newest backup that passes integrity verification, or null. */
export function findLatestValidBackup(dbPath: string): string | null {
  for (const candidate of listDatabaseBackups(dbPath)) {
    if (verifyDatabaseIntegrity(candidate).ok) return candidate;
    serverLog.warn({ candidate }, 'Skipping corrupt database backup');
  }
  return null;
}

/**
 * Recover from a corrupt live database: quarantine whatever sits at `dbPath`,
 * restore the newest integrity-verified backup when one exists, or clear the
 * path for a fresh empty database. The corrupt original is always preserved
 * under its `.corrupt-*` name. Never throws.
 */
export function recoverCorruptDatabase(dbPath: string): RecoveryResult {
  const quarantine = quarantineCorruptDatabase(dbPath);

  const backup = findLatestValidBackup(dbPath);
  if (backup) {
    const restored = restoreDatabaseBackup(backup, dbPath);
    if (restored.ok && verifyDatabaseIntegrity(dbPath).ok) {
      serverLog.warn({ restoredFrom: backup }, 'Database recovered from backup');
      return { ok: true, restoredFrom: backup, quarantinedTo: quarantine.path };
    }
    serverLog.error(
      { backup, err: restored.error },
      'Restored database backup failed verification — falling back to a fresh database',
    );
  }

  // No usable backup: leave a clean slate at dbPath. The corrupt file survives
  // under its .corrupt-* name for manual recovery.
  try {
    for (const suffix of ['', ...SIDECAR_SUFFIXES]) rmSync(`${dbPath}${suffix}`, { force: true });
    return { ok: true, freshStart: true, quarantinedTo: quarantine.path };
  } catch (error) {
    return { ok: false, error: errorMessage(error), quarantinedTo: quarantine.path };
  }
}
