// Retention for known managed runtime directories. Never treat age alone as
// ownership. The generic sweep cannot establish Docker mount ownership; the
// dedicated Freebuff reaper is the only owner of its run-root cleanup.
import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import { lstat, readdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve, sep } from 'node:path';
import { getDb } from '../db';
import { ID } from '../constants';
import { processSupervisor } from '../process-supervisor/supervisor';
import { serverLog } from '../logger';
import { canonicalizeExistingAncestor, canonicalizePath } from './platform';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RETENTION_DAYS = 30;
const DEFAULT_WAIT_MS = 5_000;
const SCAN_BUDGET_MS = 15_000;
const SESSION_NAME = new RegExp(`^[A-Za-z0-9_-]{${ID.SESSION_ID_LENGTH}}$`);
const REPOSITORY_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export interface ManagedRuntimeRetentionOptions {
  now?: number;
  retentionDays?: number;
  /** The host-managed data root; overrides are internal test seams, not API input. */
  dataRoot?: string;
  waitMs?: number;
  renameTree?: typeof renameSync;
  removeTree?: (path: string) => Promise<void>;
}

export interface ManagedRuntimeRetentionResult {
  removedSessionCliHomes: number;
  removedChatRepositories: number;
  /** Retained for older clients; generic cleanup never claims Freebuff removal. */
  removedRunRoots: number;
  pendingDirectories: number;
  failedDirectories: number;
  skippedUnverifiedDirectories: number;
  skippedUnverifiedRunRoots: number;
  referencesAvailable: boolean;
}

type Kind = 'removedSessionCliHomes' | 'removedChatRepositories';
type Identity = { dev: bigint; ino: bigint };
type Directory = Identity & { path: string };
type Attempt = {
  root: string;
  kind: Kind;
  aside: string;
  status: 'pending' | 'removed' | 'failed';
  completion: Promise<void>;
};
const attempts = new Map<string, Attempt>();
const sweeps = new Map<string, Promise<ManagedRuntimeRetentionResult>>();

function directoryIdentity(path: string): Directory | null {
  try {
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino === 0n) return null;
    if (canonicalizePath(path) !== path) return null;
    return { path, dev: stat.dev, ino: stat.ino };
  } catch {
    return null;
  }
}

function sameDirectory(expected: Directory): boolean {
  const actual = directoryIdentity(expected.path);
  return !!actual && actual.dev === expected.dev && actual.ino === expected.ino;
}

function missing(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/** Preserve unknown, redirected or unreadable ownership rather than guessing. */
function loadReferences(): { sessionIds: Set<string>; paths: Set<string> } | null {
  try {
    const db = getDb();
    // Read only identity/ownership fields. Invalid metadata is not evidence
    // that a session has no checkout.
    const rows = db
      .query(
        `
      SELECT id, working_directory AS workingDirectory,
        CASE WHEN metadata IS NULL THEN 1 WHEN json_valid(metadata) THEN CASE WHEN json_type(metadata) IN ('object', 'null') THEN 1 ELSE 0 END ELSE 0 END AS valid,
        CASE WHEN json_valid(metadata) THEN json_type(metadata, '$.gitWorkspace') END AS workspaceType,
        CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.gitWorkspace.path') END AS workspacePath,
        CASE WHEN json_valid(metadata) THEN json_extract(metadata, '$.gitWorkspace.repositoryPath') END AS repositoryPath
      FROM sessions
    `,
      )
      .all() as Array<{
      id: string;
      workingDirectory: unknown;
      valid: number;
      workspaceType: unknown;
      workspacePath: unknown;
      repositoryPath: unknown;
    }>;
    const processes = db
      .query(
        "SELECT session_id AS sessionId, cwd FROM supervised_processes WHERE status IN ('starting', 'running')",
      )
      .all() as Array<{ sessionId: string; cwd: unknown }>;
    const sessionIds = new Set([
      ...rows.map((row) => row.id),
      ...processSupervisor.getTrackedSessionIds(),
    ]);
    const paths = new Set<string>();
    const add = (value: unknown) => {
      if (value === null || value === undefined || value === '') return;
      if (typeof value !== 'string' || !isAbsolute(value))
        throw new Error('Invalid workspace reference');
      paths.add(resolve(value));
      paths.add(canonicalizeExistingAncestor(value));
    };
    for (const row of rows) {
      if (
        row.valid !== 1 ||
        (row.workspaceType !== null &&
          row.workspaceType !== 'null' &&
          row.workspaceType !== 'object')
      ) {
        throw new Error('Uncertain session workspace metadata');
      }
      if (
        row.workspaceType === 'object' &&
        (typeof row.workspacePath !== 'string' ||
          !row.workspacePath.trim() ||
          !isAbsolute(row.workspacePath))
      ) {
        throw new Error('Missing session workspace identity');
      }
      add(row.workingDirectory);
      add(row.workspacePath);
      add(row.repositoryPath);
    }
    for (const process of processes) {
      if (process.sessionId) sessionIds.add(process.sessionId);
      add(process.cwd);
    }
    return { sessionIds, paths };
  } catch {
    serverLog.warn('Runtime data retention skipped: session or process references unavailable');
    return null;
  }
}

function referenced(directory: string, paths: Set<string>): boolean {
  const prefix = directory + sep;
  // A conservative Windows spelling match may preserve extra data, never
  // authorize a deletion. Native canonical identity is checked separately.
  const compare = (value: string) => (process.platform === 'win32' ? value.toLowerCase() : value);
  return [...paths].some(
    (path) =>
      compare(path) === compare(directory) ||
      compare(path).startsWith(compare(prefix)) ||
      compare(directory).startsWith(compare(path.endsWith(sep) ? path : path + sep)),
  );
}

function referencedSession(name: string, ids: Set<string>): boolean {
  return (
    ids.has(name) ||
    (process.platform === 'win32' && [...ids].some((id) => id.toLowerCase() === name.toLowerCase()))
  );
}

function knownCliHome(path: string): boolean {
  // A session-less Devin home has accounts directly under devin-home.
  // Do not mistake that global account state for an orphan session.
  if (!SESSION_NAME.test(basename(path))) return false;
  try {
    for (const name of ['AGENTS.md', 'accounts', '.devin']) {
      const child = join(path, name);
      try {
        const stat = lstatSync(child);
        if (!stat.isSymbolicLink() && (name === 'AGENTS.md' ? stat.isFile() : stat.isDirectory()))
          return true;
      } catch {
        // An incomplete unknown home is not automatically deletable.
      }
    }
  } catch {
    return false;
  }
  return false;
}

function knownRepository(path: string): boolean {
  if (!REPOSITORY_NAME.test(basename(path))) return false;
  const marker = join(path, 'owner.json');
  try {
    const stat = lstatSync(marker);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16_384) return false;
    const owner = JSON.parse(readFileSync(marker, 'utf8')) as {
      version?: unknown;
      checkout?: unknown;
      sourceRoot?: unknown;
    };
    return (
      owner.version === 1 &&
      typeof owner.checkout === 'string' &&
      isAbsolute(owner.checkout) &&
      typeof owner.sourceRoot === 'string' &&
      isAbsolute(owner.sourceRoot) &&
      canonicalizeExistingAncestor(owner.checkout) === join(path, 'checkout')
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    // createSessionWorkspace creates UUID container + disabled-hooks before
    // cloning; the marker may not exist after a failed creation.
    return !!directoryIdentity(join(path, 'disabled-hooks'));
  }
}

/** Check actual descendants, not just the parent mtime. A recent nested
 * write or an unreadable/redirected tree means preserve. The walk is async
 * and bounded; an uncertain large tree is reported, not optimistically pruned. */
async function staleTree(
  path: string,
  cutoff: number,
  deadline: number,
): Promise<'old' | 'recent' | 'unknown'> {
  const pending = [path];
  while (pending.length > 0) {
    if (Date.now() > deadline) return 'unknown';
    const next = pending.pop()!;
    try {
      const stat = await lstat(next);
      if (!Number.isFinite(stat.mtimeMs)) return 'unknown';
      if (stat.mtimeMs > cutoff) return 'recent';
      if (stat.isSymbolicLink()) continue; // never follow links
      if (stat.isDirectory()) {
        if (canonicalizePath(next) !== next) return 'unknown';
        const children = await readdir(next);
        for (const child of children) pending.push(join(next, child));
      }
    } catch {
      return 'unknown';
    }
  }
  return 'old';
}

function beginRemoval(
  root: Directory,
  parent: Directory,
  candidate: Directory,
  kind: Kind,
  options: ManagedRuntimeRetentionOptions,
): Attempt | null {
  // Re-check identities just before rename. No fallback deleting in place.
  if (!sameDirectory(root) || !sameDirectory(parent) || !sameDirectory(candidate)) return null;
  const aside = `${candidate.path}.retention-${randomUUID()}`;
  if (!missing(aside)) return null;
  try {
    (options.renameTree ?? renameSync)(candidate.path, aside);
  } catch {
    return null;
  }
  invalidateManagedRuntimeDataUsageCache();
  const moved: Directory = { ...candidate, path: aside };
  const attempt: Attempt = {
    root: root.path,
    kind,
    aside,
    status: 'pending',
    completion: Promise.resolve(),
  };
  attempts.set(aside, attempt);
  attempt.completion = (async () => {
    try {
      if (!sameDirectory(root) || !sameDirectory(parent) || !sameDirectory(moved))
        throw new Error('Moved directory identity changed');
      await (
        options.removeTree ??
        ((target: string) => rm(target, { recursive: true, force: true, maxRetries: 3 }))
      )(aside);
      if (!missing(aside)) throw new Error('Directory still exists');
      attempt.status = 'removed';
      attempts.delete(aside);
    } catch {
      attempt.status = 'failed';
      serverLog.warn('Managed runtime removal failed; isolated aside retained');
    } finally {
      invalidateManagedRuntimeDataUsageCache();
    }
  })();
  return attempt;
}

async function waitForAttempts(owned: Attempt[], waitMs: number): Promise<void> {
  if (!owned.some((attempt) => attempt.status === 'pending')) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all(owned.map((attempt) => attempt.completion)),
      new Promise<void>((done) => {
        timer = setTimeout(done, Math.max(0, waitMs));
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function emptyResult(): ManagedRuntimeRetentionResult {
  return {
    removedSessionCliHomes: 0,
    removedChatRepositories: 0,
    removedRunRoots: 0,
    pendingDirectories: 0,
    failedDirectories: 0,
    skippedUnverifiedDirectories: 0,
    skippedUnverifiedRunRoots: 0,
    referencesAvailable: true,
  };
}

async function sweep(
  root: Directory,
  options: ManagedRuntimeRetentionOptions,
): Promise<ManagedRuntimeRetentionResult> {
  const result = emptyResult();
  const cutoff =
    (options.now ?? Date.now()) - (options.retentionDays ?? DEFAULT_RETENTION_DAYS) * DAY_MS;
  const scanDeadline = Date.now() + SCAN_BUDGET_MS;
  const observed: Attempt[] = [];
  for (const [aside, attempt] of attempts) {
    if (attempt.root !== root.path) continue;
    if (attempt.status === 'failed' && missing(aside)) attempts.delete(aside);
    else observed.push(attempt);
  }
  let references = loadReferences();
  if (!references) result.referencesAvailable = false;
  const categories: Array<{ name: string; kind: Kind | null }> = [
    { name: 'devin-home', kind: 'removedSessionCliHomes' },
    { name: 'chat-repositories', kind: 'removedChatRepositories' },
    { name: 'freebuff-runs', kind: null },
  ];
  for (const { name, kind } of categories) {
    const path = join(root.path, name);
    const parent = directoryIdentity(path);
    if (!parent) {
      if (!missing(path)) result.skippedUnverifiedDirectories++;
      continue;
    }
    let names: string[];
    try {
      names = readdirSync(parent.path);
    } catch {
      result.skippedUnverifiedDirectories++;
      continue;
    }
    for (const entry of names) {
      const candidatePath = join(parent.path, entry);
      if (attempts.has(candidatePath)) continue;
      let stat;
      try {
        stat = lstatSync(candidatePath);
      } catch {
        result.skippedUnverifiedDirectories++;
        continue;
      }
      if (stat.isSymbolicLink()) {
        result.skippedUnverifiedDirectories++;
        continue;
      }
      if (!stat.isDirectory() || stat.mtimeMs > cutoff) continue;
      if (!kind) {
        result.skippedUnverifiedRunRoots++;
        continue;
      }
      if (!references) {
        result.skippedUnverifiedDirectories++;
        continue;
      }
      const candidate = directoryIdentity(candidatePath);
      if (
        !candidate ||
        !(kind === 'removedSessionCliHomes'
          ? knownCliHome(candidatePath)
          : knownRepository(candidatePath))
      ) {
        result.skippedUnverifiedDirectories++;
        continue;
      }
      if (
        referencedSession(entry, references.sessionIds) ||
        referenced(candidatePath, references.paths)
      )
        continue;
      const freshness = await staleTree(candidatePath, cutoff, scanDeadline);
      if (freshness === 'recent') continue;
      if (freshness === 'unknown') {
        result.skippedUnverifiedDirectories++;
        continue;
      }
      // Async inspection allowed new sessions/processes to appear. Refresh
      // immediately before the synchronous identity-checked rename.
      references = loadReferences();
      if (!references) {
        result.referencesAvailable = false;
        result.skippedUnverifiedDirectories++;
        continue;
      }
      if (
        referencedSession(entry, references.sessionIds) ||
        referenced(candidatePath, references.paths)
      )
        continue;
      try {
        if (lstatSync(candidatePath).mtimeMs > cutoff) continue;
      } catch {
        result.skippedUnverifiedDirectories++;
        continue;
      }
      const attempt = beginRemoval(root, parent, candidate, kind, options);
      if (!attempt) result.failedDirectories++;
      else observed.push(attempt);
    }
  }
  await waitForAttempts(observed, options.waitMs ?? DEFAULT_WAIT_MS);
  for (const attempt of observed) {
    if (attempt.status === 'removed') result[attempt.kind]++;
    else if (attempt.status === 'pending') result.pendingDirectories++;
    else result.failedDirectories++;
  }
  invalidateManagedRuntimeDataUsageCache();
  serverLog.info(result, 'Managed runtime retention result');
  return result;
}

export async function pruneManagedRuntimeData(
  options: ManagedRuntimeRetentionOptions = {},
): Promise<ManagedRuntimeRetentionResult> {
  const requested = resolve(options.dataRoot ?? join(homedir(), '.koryphaios'));
  const result = emptyResult();
  let canonical: string;
  try {
    const stat = lstatSync(requested);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Untrusted data root');
    canonical = canonicalizePath(requested);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') result.skippedUnverifiedDirectories++;
    return result;
  }
  const days = options.retentionDays ?? DEFAULT_RETENTION_DAYS;
  if (!Number.isFinite(days) || days < 1 || !Number.isFinite(options.now ?? Date.now())) {
    result.skippedUnverifiedDirectories++;
    return result;
  }
  const identity = directoryIdentity(canonical);
  if (!identity) {
    result.skippedUnverifiedDirectories++;
    return result;
  }
  const existing = sweeps.get(canonical);
  if (existing) return existing;
  const operation = sweep(identity, options).finally(() => sweeps.delete(canonical));
  sweeps.set(canonical, operation);
  return operation;
}

export interface ManagedRuntimeStorageDirectory {
  name: string;
  bytes: number;
}

export interface ManagedRuntimeStorageUsage {
  dataRoot: string;
  retentionDays: number;
  totalBytes: number;
  directories: ManagedRuntimeStorageDirectory[];
  scannedAt: number;
}

const USAGE_CACHE_TTL_MS = 60_000;
let usageCache: { key: string; value: ManagedRuntimeStorageUsage } | null = null;
let usageGeneration = 0;

/** Drop the cached storage scan (prune does this so the next read is fresh). */
export function invalidateManagedRuntimeDataUsageCache(): void {
  usageCache = null;
  usageGeneration++;
}

/**
 * Recursively size a managed data directory off the event loop. Symlinks are
 * not followed (a managed workspace may link to another disk). Yields between
 * subdirectories so a multi-gigabyte tree never stalls streaming.
 */
async function directoryBytesAsync(root: string): Promise<number> {
  let total = 0;
  let pending = [root];
  let visited = 0;
  while (pending.length > 0) {
    const current = pending.pop()!;
    let entries;
    try {
      const stat = await lstat(current);
      if (!stat.isDirectory() || stat.isSymbolicLink() || canonicalizePath(current) !== current)
        continue;
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const child = join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        pending.push(child);
        continue;
      }
      try {
        const stat = await lstat(child);
        if (stat.isFile()) total += stat.size;
      } catch {
        // A file removed mid-scan keeps the rest of the total accurate.
      }
      visited += 1;
      if (visited % 256 === 0)
        await new Promise<void>((resolveYield) => setTimeout(resolveYield, 0));
    }
  }
  return total;
}

/**
 * Sizes for the settings surface: one entry per top-level directory under the
 * managed data root (`~/.koryphaios`), sorted largest first. Cached briefly so
 * opening Settings repeatedly does not rescan the data root every time.
 */
export async function managedRuntimeDataUsage(
  options: {
    dataRoot?: string;
    retentionDays?: number;
    force?: boolean;
    now?: number;
  } = {},
): Promise<ManagedRuntimeStorageUsage> {
  const requested = resolve(options.dataRoot ?? join(homedir(), '.koryphaios'));
  let root = requested;
  try {
    const stat = lstatSync(requested);
    if (stat.isDirectory() && !stat.isSymbolicLink()) root = canonicalizePath(requested);
  } catch {
    /* missing data root */
  }
  const retentionDays = options.retentionDays ?? DEFAULT_RETENTION_DAYS;
  if (
    !options.force &&
    usageCache &&
    usageCache.key === root &&
    usageCache.value.retentionDays === retentionDays
  ) {
    const age = (options.now ?? Date.now()) - usageCache.value.scannedAt;
    // A test clock that moved backwards also invalidates the cached scan.
    if (age >= 0 && age < USAGE_CACHE_TTL_MS) return usageCache.value;
  }
  const generation = usageGeneration;
  let names: string[] = [];
  try {
    if (!directoryIdentity(root)) throw new Error('Untrusted data root');
    names = (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    names = [];
  }
  const directories: ManagedRuntimeStorageDirectory[] = [];
  for (const name of names) {
    const bytes = await directoryBytesAsync(join(root, name));
    directories.push({ name, bytes });
    await new Promise<void>((resolveYield) => setTimeout(resolveYield, 0));
  }
  directories.sort((left, right) => right.bytes - left.bytes);
  const usage: ManagedRuntimeStorageUsage = {
    dataRoot: root,
    retentionDays,
    totalBytes: directories.reduce((sum, entry) => sum + entry.bytes, 0),
    directories,
    scannedAt: options.now ?? Date.now(),
  };
  if (generation === usageGeneration) usageCache = { key: root, value: usage };
  return usage;
}
