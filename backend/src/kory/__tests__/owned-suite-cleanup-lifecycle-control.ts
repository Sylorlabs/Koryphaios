import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

type Lifecycle = 'process-exit' | 'explicit-db-close';

// This diagnostic is only for the standard isolated Windows Bun 1.4.3
// runner. It never receives a user-selected path and never reads file bodies.
function ownedCanonical(path: string, kind: 'directory' | 'file'): string {
  const raw = lstatSync(path, { bigint: true });
  const canonical = realpathSync.native(path);
  const current = lstatSync(canonical, { bigint: true });
  const required = (stat: typeof raw) =>
    !stat.isSymbolicLink() && (kind === 'directory' ? stat.isDirectory() : stat.isFile());
  if (
    !required(raw) ||
    !required(current) ||
    raw.ino <= 0n ||
    raw.ino !== current.ino ||
    raw.dev !== current.dev
  )
    throw new Error('Synthetic isolated ownership mismatch');
  return canonical;
}

function isolatedFixtureScope(): { temp: string; database: string } {
  if (
    process.platform !== 'win32' ||
    Bun.version !== '1.4.3' ||
    process.env.NODE_ENV !== 'test' ||
    process.env.KORY_RUN_LIVE_PROVIDER_TESTS !== '0' ||
    process.env.KORY_DISABLE_CLI_AUTODETECT !== '1'
  )
    throw new Error('Synthetic managed-runner prerequisite unavailable');
  const home = process.env.HOME;
  if (!home) throw new Error('Synthetic home unavailable');
  const index = basename(home);
  const suite = dirname(dirname(home));
  if (
    !/^[1-9][0-9]*$/u.test(index) ||
    basename(dirname(home)) !== 'home' ||
    !basename(suite).startsWith('kory-test-') ||
    join(suite, 'home', index) !== home
  )
    throw new Error('Synthetic suite shape mismatch');
  const rawTemp = join(home, 'tmp');
  const rawProject = join(home, 'project');
  const rawDb = join(suite, 'db', `${index}.db`);
  const expected = {
    USERPROFILE: home,
    TMPDIR: rawTemp,
    TEMP: rawTemp,
    TMP: rawTemp,
    PROJECT_ROOT: rawProject,
    DATABASE_URL: `sqlite:${rawDb}`,
    KORYPHAIOS_DATA_DIR: join(home, '.koryphaios'),
    KORYPHAIOS_SKILLS_HOME: join(home, '.koryphaios', 'skills'),
  };
  if (Object.entries(expected).some(([name, value]) => process.env[name] !== value))
    throw new Error('Synthetic isolated context mismatch');
  const canonicalSuite = ownedCanonical(suite, 'directory');
  const canonicalHome = ownedCanonical(home, 'directory');
  const canonicalTemp = ownedCanonical(rawTemp, 'directory');
  const canonicalProject = ownedCanonical(rawProject, 'directory');
  const canonicalDb = ownedCanonical(rawDb, 'file');
  if (
    canonicalHome !== join(canonicalSuite, 'home', index) ||
    canonicalTemp !== join(canonicalHome, 'tmp') ||
    canonicalProject !== join(canonicalHome, 'project') ||
    canonicalDb !== join(canonicalSuite, 'db', `${index}.db`)
  )
    throw new Error('Synthetic canonical context mismatch');
  return { temp: canonicalTemp, database: canonicalDb };
}

function writeRegularTree(temp: string): void {
  const raw = mkdtempSync(join(temp, 'kory-cleanup-lifecycle-'));
  const root = ownedCanonical(raw, 'directory');
  if (dirname(root) !== temp) throw new Error('Synthetic marker ownership mismatch');
  const library = join(root, 'synthetic-library');
  mkdirSync(library);
  // Same fixed count in both arms, only ordinary authored bytes. This models
  // the shape of a library, not its actual skill contents or qualification.
  for (let index = 0; index < 186; index++) {
    const entry = join(library, `entry-${String(index).padStart(3, '0')}`);
    mkdirSync(entry);
    const staged = join(entry, 'ordinary-marker.tmp');
    const fd = openSync(staged, 'wx', 0o600);
    try {
      writeFileSync(fd, 'Ordinary synthetic owned cleanup fixture.\n', 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(staged, join(entry, 'ordinary-marker.txt'));
  }
  // Do not remove this tree here. The existing managed runner owns its one
  // and only suite cleanup after the real direct child closes.
}

export async function runOwnedSuiteCleanupLifecycle(lifecycle: Lifecycle): Promise<void> {
  let stage:
    'isolated-scope' | 'closed-regular-tree' | 'existing-preload-db' | 'explicit-db-close' =
    'isolated-scope';
  try {
    const scope = isolatedFixtureScope();
    stage = 'closed-regular-tree';
    writeRegularTree(scope.temp);
    stage = 'existing-preload-db';
    // The actual standard runner already preloaded and migrated this isolated
    // DB. Do not construct a substitute database or inspect any of its data.
    const { getDb } = await import('../../db');
    const database = getDb();
    if (ownedCanonical(database.filename, 'file') !== scope.database)
      throw new Error('Synthetic preload database identity mismatch');
    database.exec('SELECT 1;');
    if (database.inTransaction)
      throw new Error('Synthetic preload database transaction remains active');
    if (lifecycle === 'explicit-db-close') {
      // Last operation in this single-case diagnostic only. The other arm
      // deliberately retains the original process-exit resource lifecycle.
      stage = 'explicit-db-close';
      // Bun1.4.3 close(true) requests strict closure and reports an error;
      // default close(false) may defer the underlying connection release.
      database.close(true);
    }
  } catch {
    // No path, payload, error text or native report enters this diagnostic.
    throw new Error(`Owned suite synthetic control failed: ${stage}.`);
  }
}
