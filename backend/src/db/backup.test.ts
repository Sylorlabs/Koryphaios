import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  backupsDirectory,
  createDatabaseBackup,
  createDatabaseBackupAsync,
  findLatestValidBackup,
  listDatabaseBackups,
  quarantineCorruptDatabase,
  recoverCorruptDatabase,
  restoreDatabaseBackup,
  verifyDatabaseIntegrity,
} from './backup';

const temporaryDirectories: string[] = [];
const openDatabases: Database[] = [];

afterEach(() => {
  for (const database of openDatabases.splice(0)) {
    try {
      database.close();
    } catch {
      /* already closed */
    }
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function tempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kory-backup-'));
  temporaryDirectories.push(dir);
  return dir;
}

function createDatabaseWithRow(dbPath: string): void {
  const db = new Database(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('CREATE TABLE items (id TEXT PRIMARY KEY, value TEXT);');
  db.run("INSERT INTO items (id, value) VALUES ('one', 'alpha')");
  db.close();
}

function readValue(dbPath: string): string | null {
  const db = new Database(dbPath);
  openDatabases.push(db);
  const row = db.query<{ value: string }, []>("SELECT value FROM items WHERE id = 'one'").get();
  return row?.value ?? null;
}

describe('database backups', () => {
  test('creates a consistent backup that restores all data', () => {
    const root = tempRoot();
    const dbPath = join(root, 'koryphaios.db');
    createDatabaseWithRow(dbPath);

    const backup = createDatabaseBackup(dbPath, 'manual');
    expect(backup.ok).toBe(true);
    expect(backup.path).toBeDefined();
    expect(existsSync(backup.path!)).toBe(true);
    expect(backup.path!.startsWith(backupsDirectory(dbPath))).toBe(true);

    const restoredPath = join(root, 'restored.db');
    expect(restoreDatabaseBackup(backup.path!, restoredPath).ok).toBe(true);
    expect(readValue(restoredPath)).toBe('alpha');
  });

  test('returns a failure result rather than throwing for an in-memory database', () => {
    const backup = createDatabaseBackup(':memory:', 'manual');
    expect(backup.ok).toBe(false);
    expect(backup.error).toBeDefined();
  });

  test('keeps only the newest ten backups', () => {
    const root = tempRoot();
    const dbPath = join(root, 'koryphaios.db');
    createDatabaseWithRow(dbPath);

    let lastPath: string | undefined;
    for (let i = 0; i < 12; i++) {
      const backup = createDatabaseBackup(dbPath, 'periodic');
      expect(backup.ok).toBe(true);
      lastPath = backup.path;
    }

    const retained = listDatabaseBackups(dbPath);
    expect(retained.length).toBe(10);
    // The most recent backup survives; the oldest two were pruned with any
    // -wal/-shm sidecars they carried.
    expect(lastPath).toBeDefined();
    expect(retained[0]).toBe(lastPath!);
    expect(
      readdirSync(backupsDirectory(dbPath)).filter((name) => name.endsWith('.db')).length,
    ).toBe(10);
  });
});

describe('verifyDatabaseIntegrity', () => {
  test('reports a healthy database as ok', () => {
    const root = tempRoot();
    const dbPath = join(root, 'good.db');
    createDatabaseWithRow(dbPath);
    expect(verifyDatabaseIntegrity(dbPath).ok).toBe(true);
  });

  test('detects a file that is not a valid database', () => {
    const root = tempRoot();
    const dbPath = join(root, 'corrupt.db');
    createDatabaseWithRow(dbPath);
    // Overwrite with garbage — a byte flip can land on a page SQLite never
    // reads, so a full garbage write is the reliable corruption method.
    writeFileSync(dbPath, Buffer.alloc(8192, 0xab));

    const result = verifyDatabaseIntegrity(dbPath);
    expect(result.ok).toBe(false);
    expect(result.error).toBeDefined();
  });
});

describe('quarantineCorruptDatabase', () => {
  test('preserves the corrupt file and its sidecars under .corrupt-* names', () => {
    const root = tempRoot();
    const dbPath = join(root, 'koryphaios.db');
    createDatabaseWithRow(dbPath);
    writeFileSync(`${dbPath}-wal`, 'stale-wal');
    writeFileSync(`${dbPath}-shm`, 'stale-shm');

    const result = quarantineCorruptDatabase(dbPath);
    expect(result.ok).toBe(true);
    expect(result.path).toBeDefined();

    expect(existsSync(dbPath)).toBe(false);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);

    const names = readdirSync(root);
    expect(names.some((name) => name.startsWith('koryphaios.db.corrupt-'))).toBe(true);
    expect(names.some((name) => name.startsWith('koryphaios.db-wal.corrupt-'))).toBe(true);
    expect(names.some((name) => name.startsWith('koryphaios.db-shm.corrupt-'))).toBe(true);
    expect(readValue(result.path!)).toBe('alpha');
  });

  test('is a no-op success when the database file is already gone', () => {
    const root = tempRoot();
    const result = quarantineCorruptDatabase(join(root, 'missing.db'));
    expect(result.ok).toBe(true);
  });
});

describe('recoverCorruptDatabase', () => {
  test('restores the newest valid backup over a corrupt database', () => {
    const root = tempRoot();
    const dbPath = join(root, 'koryphaios.db');
    createDatabaseWithRow(dbPath);
    const backup = createDatabaseBackup(dbPath, 'pre-migration');
    expect(backup.ok).toBe(true);

    writeFileSync(dbPath, Buffer.alloc(4096, 0xcd));

    const recovery = recoverCorruptDatabase(dbPath);
    expect(recovery.ok).toBe(true);
    expect(recovery.restoredFrom).toBe(backup.path!);
    expect(recovery.freshStart).toBeUndefined();
    expect(recovery.quarantinedTo).toBeDefined();
    expect(existsSync(recovery.quarantinedTo!)).toBe(true);

    expect(readValue(dbPath)).toBe('alpha');
  });

  test('skips a corrupt backup in favour of an older valid one', () => {
    const root = tempRoot();
    const dbPath = join(root, 'koryphaios.db');
    createDatabaseWithRow(dbPath);
    const first = createDatabaseBackup(dbPath, 'manual');
    const second = createDatabaseBackup(dbPath, 'manual');
    expect(first.ok && second.ok).toBe(true);

    writeFileSync(second.path!, Buffer.alloc(4096, 0xef));
    expect(findLatestValidBackup(dbPath)).toBe(first.path!);
  });

  test('clears the path for a fresh database when no backup exists', () => {
    const root = tempRoot();
    const dbPath = join(root, 'koryphaios.db');
    createDatabaseWithRow(dbPath);
    writeFileSync(dbPath, Buffer.alloc(4096, 0xcd));

    const recovery = recoverCorruptDatabase(dbPath);
    expect(recovery.ok).toBe(true);
    expect(recovery.freshStart).toBe(true);
    expect(recovery.restoredFrom).toBeUndefined();

    // The corrupt original survives for manual recovery, and a fresh empty
    // database can be opened at the live path.
    expect(recovery.quarantinedTo).toBeDefined();
    expect(existsSync(recovery.quarantinedTo!)).toBe(true);
    const db = new Database(dbPath);
    openDatabases.push(db);
    db.exec('CREATE TABLE fresh_start (id TEXT)');
    expect(
      db.query("SELECT name FROM sqlite_master WHERE name = 'fresh_start'").get(),
    ).not.toBeNull();
  });
});

describe('asynchronous database backup', () => {
  test('snapshots a live database without blocking and restores intact', async () => {
    const root = tempRoot();
    const dbPath = join(root, 'live.db');
    const live = new Database(dbPath);
    openDatabases.push(live);
    live.exec('PRAGMA journal_mode = WAL;');
    live.exec('CREATE TABLE items (id TEXT PRIMARY KEY, value TEXT);');
    live.run("INSERT INTO items (id, value) VALUES ('one', 'alpha')");

    let held = 0;
    let released = 0;
    const result = await createDatabaseBackupAsync(dbPath, 'test', () => {
      held++;
      // A write that lands while the copy is in flight must not corrupt it.
      live.run("INSERT INTO items (id, value) VALUES ('two', 'beta')");
      return () => {
        released++;
      };
    });

    expect(result.ok).toBe(true);
    expect([held, released]).toEqual([1, 1]);
    expect(verifyDatabaseIntegrity(result.path!).ok).toBe(true);
    expect(readValue(result.path!)).toBe('alpha');
    expect(listDatabaseBackups(dbPath)).toEqual([result.path!]);
  });
});
