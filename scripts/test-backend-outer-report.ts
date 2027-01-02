// Windows-only captured ordinary test completion. Native Bun 1.4.3 writes
// this private report before VM exit. Never read the report body or use its
// metric values as process status.
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  rmdirSync,
  type BigIntStats,
} from 'node:fs';
import { join, relative, sep } from 'node:path';

export const WINDOWS_OUTER_REPORT_POST_MS = 5_000;
export const WINDOWS_OUTER_REPORT_POLL_MS = 50;
export const WINDOWS_OUTER_REPORT_CLOSE_GRACE_MS = 10_000;
const VERIFIED_BUN_VERSION = '1.4.3';
// An admission/read boundary, not a claim that the native reporter itself
// bounds its file writes. Read only fixed framing regardless of report size.
const MAX_REPORT_BYTES = 64 * 1024 * 1024;
const MAX_SUITE_PREFIX_BYTES = 4096;
const XML = Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n');
const ROOT_PREFIX = Buffer.from('<testsuites name="bun test" ');
const END = Buffer.from('</testsuites>\n');
const METRICS =
  /^<testsuites name="bun test" tests="[0-9]+" assertions="[0-9]+" failures="[0-9]+" skipped="[0-9]+" time="[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?">\n$/u;
const CONFLICTING_FLAGS = new Set([
  '--reporter',
  '--reporter-outfile',
  '--dots',
  '--config',
  '--env-file',
  '--cwd',
  '--watch',
  '--hot',
  '--parallel',
  '--parallel-delay',
  '--test-worker',
  '--pass-with-no-tests',
  '--',
]);

export function assertManagedWindowsOuterReportOptions(
  testArguments: readonly string[],
  env: NodeJS.ProcessEnv,
  version: string,
): void {
  if (version !== VERIFIED_BUN_VERSION)
    throw new Error(
      'Managed Windows backend files require the verified Bun 1.4.3 native reporter.',
    );
  for (const [name, value] of Object.entries(env)) {
    const upper = name.toUpperCase();
    if (upper === 'KORY_RUN_LIVE_PROVIDER_TESTS' && value === '1')
      throw new Error('Managed Windows backend files require closed transport.');
    if (
      (upper === 'BUN_OPTIONS' && Boolean(value)) ||
      upper.startsWith('BUN_TEST_') ||
      upper.startsWith('JUNIT_')
    ) {
      throw new Error('Managed Windows backend files do not accept ambient reporter options.');
    }
  }
  if (
    testArguments.some(
      (argument) =>
        CONFLICTING_FLAGS.has(argument.split('=', 1)[0]!) ||
        (argument.startsWith('-c') && !argument.startsWith('--')),
    )
  ) {
    throw new Error(
      'Managed Windows backend files do not accept custom reporter or execution mode flags.',
    );
  }
}

function sameIdentity(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino > 0n && a.ino === b.ino;
}

function sameFileObservation(a: BigIntStats, b: BigIntStats): boolean {
  return (
    sameIdentity(a, b) &&
    a.isFile() &&
    b.isFile() &&
    !a.isSymbolicLink() &&
    !b.isSymbolicLink() &&
    a.nlink === 1n &&
    b.nlink === 1n &&
    a.size === b.size &&
    typeof a.mtimeNs === 'bigint' &&
    typeof a.ctimeNs === 'bigint' &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

function ownDirectory(path: string, expected: BigIntStats): boolean {
  const stat = lstatSync(path, { bigint: true });
  return (
    stat.isDirectory() &&
    !stat.isSymbolicLink() &&
    sameIdentity(stat, expected) &&
    realpathSync.native(path) === path
  );
}

function absent(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
}

export function assertNoManagedWindowsOuterConfig(projectRoot: string): void {
  // The verified ordinary project has no cwd reporter config; the child
  // already has a fresh HOME and is invoked with --no-env-file.
  if (!absent(join(projectRoot, 'bunfig.toml')) || !absent(join(projectRoot, '.bunfig.toml'))) {
    throw new Error(
      'Managed Windows backend files do not accept a project Bun reporter configuration.',
    );
  }
}

/** Actual Windows native suite spelling observed with pinned Bun is backslash.
 * Do not accept absolute, alternate, aliased, or unverified XML spellings. */
export function windowsOuterSuitePrefix(display: string): Buffer {
  if (
    !display.startsWith('backend/') ||
    !display.endsWith('.test.ts') ||
    display
      .split('/')
      .some((part) => !/^[A-Za-z0-9._-]+$/u.test(part) || part === '.' || part === '..')
  ) {
    throw new Error(
      'Managed Windows native report requires a canonical ordinary backend test path.',
    );
  }
  const name = display.replaceAll('/', '\\');
  const prefix = Buffer.from('  <testsuite name="' + name + '" file="' + name + '" ');
  if (prefix.length > MAX_SUITE_PREFIX_BYTES)
    throw new Error('Managed Windows native report suite path exceeds its bounded framing.');
  return prefix;
}

export function expectedWindowsOuterSuitePrefix(projectRoot: string, file: string): Buffer {
  const display = relative(projectRoot, file).split(sep).join('/');
  const expected = windowsOuterSuitePrefix(display);
  const stat = lstatSync(file, { bigint: true });
  const canonicalProject = realpathSync.native(projectRoot);
  const canonicalFile = realpathSync.native(file);
  const canonicalStat = lstatSync(canonicalFile, { bigint: true });
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    !canonicalStat.isFile() ||
    !sameIdentity(stat, canonicalStat) ||
    relative(canonicalProject, canonicalFile).split(sep).join('/') !== display
  ) {
    throw new Error('Managed Windows native report cannot verify the exact test path.');
  }
  return expected;
}

export interface WindowsOuterReportRoot {
  suitePath: string;
  suiteStat: BigIntStats;
  container: string;
  containerStat: BigIntStats;
  active: Set<string>;
  stop: boolean;
  cleanupFailed: boolean;
}

export interface WindowsOuterReport {
  root: WindowsOuterReportRoot;
  directory: string;
  directoryStat: BigIntStats;
  path: string;
  prefix: Buffer;
}

export type OuterReportObservation =
  | { state: 'missing' | 'unavailable'; stat?: never }
  | { state: 'incomplete' | 'invalid'; stat?: BigIntStats }
  | { state: 'complete'; stat: BigIntStats };

/** Bind rollback to the directory stat captured immediately after creation.
 * Realpath may spell a Windows temporary parent differently; require the
 * actual raw and canonical identities, never delete a replaced directory. */
export function removeEmptyWindowsOwnedDirectory(path: string, created?: BigIntStats): boolean {
  try {
    if (!created || !created.isDirectory() || created.isSymbolicLink()) return false;
    const current = lstatSync(path, { bigint: true });
    const canonical = realpathSync.native(path);
    if (
      !current.isDirectory() ||
      current.isSymbolicLink() ||
      !sameIdentity(created, current) ||
      !ownDirectory(canonical, created)
    ) {
      return false;
    }
    rmdirSync(path);
    return absent(path);
  } catch {
    return false;
  }
}

export function createWindowsOuterReportRoot(
  suiteRoot: string,
  created: BigIntStats,
): WindowsOuterReportRoot {
  const original = lstatSync(suiteRoot, { bigint: true });
  const suitePath = realpathSync.native(suiteRoot);
  const suiteStat = lstatSync(suitePath, { bigint: true });
  if (
    !created.isDirectory() ||
    created.isSymbolicLink() ||
    !original.isDirectory() ||
    original.isSymbolicLink() ||
    !sameIdentity(created, original) ||
    !ownDirectory(suitePath, suiteStat) ||
    !sameIdentity(original, suiteStat)
  ) {
    throw new Error('Managed Windows backend suite root identity is unavailable.');
  }
  const container = join(suitePath, 'outer-reports');
  mkdirSync(container, { mode: 0o700, recursive: false });
  const containerStat = lstatSync(container, { bigint: true });
  if (!ownDirectory(container, containerStat))
    throw new Error('Managed Windows native report container identity is unavailable.');
  return {
    suitePath,
    suiteStat,
    container,
    containerStat,
    active: new Set(),
    stop: false,
    cleanupFailed: false,
  };
}

function ownContainer(root: WindowsOuterReportRoot): boolean {
  return (
    ownDirectory(root.suitePath, root.suiteStat) && ownDirectory(root.container, root.containerStat)
  );
}

export function createWindowsOuterReport(
  root: WindowsOuterReportRoot,
  prefix: Buffer,
): WindowsOuterReport {
  if (root.stop) throw new Error('Managed Windows native report processing has stopped.');
  let owned = false;
  try {
    owned = ownContainer(root);
  } catch {
    // An unreadable owner is just as unsafe as a mismatched owner.
  }
  if (!owned) {
    root.cleanupFailed = true;
    root.stop = true;
    throw new Error('Managed Windows native report container identity is unavailable.');
  }
  const raw = mkdtempSync(join(root.container, 'file-'));
  let rawStat: BigIntStats | undefined;
  try {
    // The first filesystem observation after creation binds rollback identity.
    rawStat = lstatSync(raw, { bigint: true });
    const directory = realpathSync.native(raw);
    const directoryStat = lstatSync(directory, { bigint: true });
    const path = join(directory, 'outer.xml');
    if (
      directory !== raw ||
      !ownContainer(root) ||
      !ownDirectory(directory, directoryStat) ||
      !rawStat.isDirectory() ||
      rawStat.isSymbolicLink() ||
      !sameIdentity(rawStat, directoryStat) ||
      !absent(path)
    ) {
      throw new Error(
        'Managed Windows native report destination is not uniquely owned and absent.',
      );
    }
    return { root, directory, directoryStat, path, prefix };
  } catch (error) {
    // No child has been started. Remove only our empty fresh directory.
    try {
      if (!ownContainer(root) || !removeEmptyWindowsOwnedDirectory(raw, rawStat))
        throw new Error('Fresh directory rollback identity unavailable');
    } catch {
      root.stop = true;
      root.cleanupFailed = true;
    }
    throw error;
  }
}

function ownReportDirectory(report: WindowsOuterReport): boolean {
  return ownContainer(report.root) && ownDirectory(report.directory, report.directoryStat);
}

function readExact(fd: number, length: number, position: number): Buffer | null {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const count = readSync(fd, buffer, offset, length - offset, position + offset);
    if (count === 0) return null;
    offset += count;
  }
  return buffer;
}

function readMetricLine(fd: number, position: number): Buffer | null {
  const buffer = Buffer.alloc(256);
  const prefix = readExact(fd, ROOT_PREFIX.length, position);
  if (!prefix?.equals(ROOT_PREFIX)) return null;
  ROOT_PREFIX.copy(buffer);
  for (let i = ROOT_PREFIX.length; i < buffer.length; i++) {
    if (readSync(fd, buffer, i, 1, position + i) !== 1) return null;
    const byte = buffer[i]!;
    if (byte === 10) return buffer.subarray(0, i + 1);
    if (!/[a-zA-Z0-9 .+\-=>"]/u.test(String.fromCharCode(byte))) return null;
  }
  return null;
}

function inspectFraming(
  fd: number,
  size: number,
  expectedPrefix: Buffer,
): 'complete' | 'incomplete' | 'invalid' {
  if (size < XML.length + END.length) return 'incomplete';
  const end = readExact(fd, END.length, size - END.length);
  if (!end?.equals(END)) return 'incomplete';
  const xml = readExact(fd, XML.length, 0);
  if (!xml?.equals(XML)) return 'invalid';
  const metrics = readMetricLine(fd, XML.length);
  if (!metrics || !METRICS.test(metrics.toString('ascii'))) return 'invalid';
  const prefix = readExact(fd, expectedPrefix.length, XML.length + metrics.length);
  return prefix?.equals(expectedPrefix) ? 'complete' : 'invalid';
}

/** Observe a private native path. Never extract failure data, hostname, body,
 * suite metrics, XML entities or arbitrary paths. Incomplete/locked while the
 * native writer is running is pending; final close still needs valid framing. */
export function inspectWindowsOuterReport(report: WindowsOuterReport): OuterReportObservation {
  let fd: number | undefined;
  try {
    if (!ownReportDirectory(report)) return { state: 'invalid' };
    let before: BigIntStats;
    try {
      before = lstatSync(report.path, { bigint: true });
    } catch (error) {
      return {
        state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable',
      };
    }
    if (
      !before.isFile() ||
      before.isSymbolicLink() ||
      before.nlink !== 1n ||
      before.ino <= 0n ||
      realpathSync.native(report.path) !== report.path
    ) {
      return { state: 'invalid' };
    }
    fd = openSync(
      report.path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const opened = fstatSync(fd, { bigint: true });
    if (!sameFileObservation(before, opened)) return { state: 'unavailable' };
    const framing =
      opened.size > BigInt(MAX_REPORT_BYTES)
        ? 'invalid'
        : inspectFraming(fd, Number(opened.size), report.prefix);
    const after = fstatSync(fd, { bigint: true });
    const afterPath = lstatSync(report.path, { bigint: true });
    if (
      !sameFileObservation(opened, after) ||
      !sameFileObservation(after, afterPath) ||
      !ownReportDirectory(report) ||
      realpathSync.native(report.path) !== report.path
    ) {
      return { state: 'unavailable' };
    }
    // Even a red regular framing may be safely removed after close, but only
    // using this exact same-handle stable identity; never guess at a path.
    return framing === 'complete'
      ? { state: 'complete', stat: after }
      : { state: framing, stat: after };
  } catch {
    return { state: 'unavailable' };
  } finally {
    // A descriptor close failure is not a valid observation.
    if (fd !== undefined) closeSync(fd);
  }
}

export function sameCompletedWindowsOuterReport(
  first: Extract<OuterReportObservation, { state: 'complete' }>,
  final: OuterReportObservation,
): boolean {
  return final.state === 'complete' && sameFileObservation(first.stat, final.stat);
}

/** Prefer the actually observed final seal if it is the same file, or the
 * first complete seal when the file disappeared or changed identity. A fast
 * child with no prior poll still binds removal to its exact final observation. */
export function windowsOuterReportCleanupSeal(
  first: Extract<OuterReportObservation, { state: 'complete' }> | undefined,
  final: OuterReportObservation,
): BigIntStats | undefined {
  if (!first) return final.stat;
  return final.stat && sameIdentity(first.stat, final.stat) ? final.stat : first.stat;
}

/** Exact per-file cleanup, only after actual child close (or failed spawn).
 * An existing report always needs an observed stable seal. Never recurse
 * through the report directory or delete another identity. */
export function removeWindowsOuterReport(
  report: WindowsOuterReport,
  observed?: BigIntStats,
): boolean {
  try {
    if (!ownReportDirectory(report)) return false;
    if (!absent(report.path)) {
      const stat = lstatSync(report.path, { bigint: true });
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.nlink !== 1n ||
        stat.ino <= 0n ||
        !observed ||
        !sameFileObservation(observed, stat) ||
        realpathSync.native(report.path) !== report.path
      ) {
        return false;
      }
      rmSync(report.path, { force: false });
      if (!absent(report.path)) return false;
    }
    if (!ownReportDirectory(report)) return false;
    rmdirSync(report.directory);
    return absent(report.directory);
  } catch {
    return false;
  }
}

type ManagedSuiteCleanupStage =
  | 'active-direct-child'
  | 'prior-private-cleanup'
  | 'initial-owner'
  | 'remove-container'
  | 'container-absence'
  | 'final-suite-owner'
  | 'remove-suite'
  | 'suite-absence';

type ManagedSuiteCleanupReason =
  | 'condition-false'
  | 'EACCES'
  | 'EPERM'
  | 'EBUSY'
  | 'ENOTEMPTY'
  | 'EEXIST'
  | 'ENOENT'
  | 'ENOTDIR'
  | 'EISDIR'
  | 'EIO'
  | 'EMFILE'
  | 'ENFILE'
  | 'ELOOP'
  | 'other-exception';

type ManagedSuiteCleanupOutcome =
  | { cleaned: true }
  | { cleaned: false; stage: ManagedSuiteCleanupStage; reason: ManagedSuiteCleanupReason };

function managedSuiteCleanupException(error: unknown): ManagedSuiteCleanupReason {
  // Closed enum only: never return an exception message, path, stack or body.
  try {
    const code =
      error && typeof error === 'object'
        ? Object.getOwnPropertyDescriptor(error, 'code')?.value
        : undefined;
    switch (code) {
      case 'EACCES':
      case 'EPERM':
      case 'EBUSY':
      case 'ENOTEMPTY':
      case 'EEXIST':
      case 'ENOENT':
      case 'ENOTDIR':
      case 'EISDIR':
      case 'EIO':
      case 'EMFILE':
      case 'ENFILE':
      case 'ELOOP':
        return code;
    }
  } catch {
    // A missing or unreadable code is itself no additional evidence.
  }
  return 'other-exception';
}

/** Diagnostic-only view of the existing cleanup predicates and operations.
 * No probes, retries, changes to deletion, or private report content. */
export function removeWindowsManagedSuiteWithWitness(
  root: WindowsOuterReportRoot,
): ManagedSuiteCleanupOutcome {
  let stage: ManagedSuiteCleanupStage = 'active-direct-child';
  const refused = (): ManagedSuiteCleanupOutcome => ({
    cleaned: false,
    stage,
    reason: 'condition-false',
  });
  try {
    if (root.active.size !== 0) return refused();
    stage = 'prior-private-cleanup';
    if (root.cleanupFailed) return refused();
    stage = 'initial-owner';
    if (!ownContainer(root)) return refused();
    stage = 'remove-container';
    rmdirSync(root.container);
    stage = 'container-absence';
    if (!absent(root.container)) return refused();
    stage = 'final-suite-owner';
    if (!ownDirectory(root.suitePath, root.suiteStat)) return refused();
    stage = 'remove-suite';
    rmSync(root.suitePath, { recursive: true, force: false });
    stage = 'suite-absence';
    return absent(root.suitePath) ? { cleaned: true } : refused();
  } catch (error) {
    return { cleaned: false, stage, reason: managedSuiteCleanupException(error) };
  }
}

/** All direct children must have closed and all private report files must have
 * been individually removed. Refuse recursive suite cleanup if uncertain. */
export function removeWindowsManagedSuite(root: WindowsOuterReportRoot): boolean {
  return removeWindowsManagedSuiteWithWitness(root).cleaned;
}

/** Never promote a real nonzero/forced exit. A missing/invalid report or
 * unverified cleanup makes a real zero nonzero in the managed mode only. */
export function reconcileWindowsOuterReport(
  result: { status: number; diagnostic: string },
  valid: boolean,
  cleaned: boolean,
): { status: number; diagnostic: string } {
  if (valid && cleaned) return result;
  return {
    status: result.status || 1,
    diagnostic:
      result.diagnostic +
      (valid ? '' : 'Native outer test report was absent or unverified. Not release-green.\n') +
      (cleaned ? '' : 'Private native report cleanup was not verified. Not release-green.\n'),
  };
}
