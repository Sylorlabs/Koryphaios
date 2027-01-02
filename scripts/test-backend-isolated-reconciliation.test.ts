import { expect, test } from 'bun:test';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  assertManagedWindowsOuterReportOptions,
  assertNoManagedWindowsOuterConfig,
  createWindowsOuterReport,
  createWindowsOuterReportRoot,
  expectedWindowsOuterSuitePrefix,
  inspectWindowsOuterReport,
  reconcileWindowsOuterReport,
  removeEmptyWindowsOwnedDirectory,
  removeWindowsManagedSuite,
  removeWindowsManagedSuiteWithWitness,
  removeWindowsOuterReport,
  sameCompletedWindowsOuterReport,
  windowsOuterReportCleanupSeal,
  windowsOuterSuitePrefix,
} from './test-backend-outer-report';
import { classifyBackendTestExit } from './test-backend-isolated';

test('normal process completion preserves exact status', () => {
  expect(classifyBackendTestExit(0, null, false, false)).toEqual({ status: 0, diagnostic: '' });
  expect(classifyBackendTestExit(2, null, false, false).status).toBe(2);
});

test('timeouts and all forced or unexpected termination remain release failures', () => {
  expect(classifyBackendTestExit(null, 'SIGKILL', true, false).diagnostic).toContain(
    'Hard timeout',
  );
  const summary = classifyBackendTestExit(null, 'SIGKILL', false, true);
  expect(summary.status).toBe(1);
  expect(summary.diagnostic).toContain('Not release-green');
  expect(classifyBackendTestExit(0, null, false, true).status).toBe(1);
  expect(classifyBackendTestExit(null, 'SIGTERM', false, false).status).toBe(1);
  expect(classifyBackendTestExit(null, null, false, false).status).toBe(1);
});

test('managed Windows native reporter refuses conflicting caller configuration', () => {
  expect(() =>
    assertManagedWindowsOuterReportOptions(['--test-name-pattern', 'ordinary'], {}, '1.4.3'),
  ).not.toThrow();
  for (const args of [
    ['--reporter', 'junit'],
    ['--reporter=junit'],
    ['--reporter-outfile', 'not-used'],
    ['--reporter-outfile=not-used'],
    ['--dots'],
    ['--config', 'not-used'],
    ['-cnot-used'],
    ['--env-file', 'not-used'],
    ['--env-file=not-used'],
    ['--cwd', 'not-used'],
    ['--cwd=not-used'],
    ['--watch'],
    ['--hot'],
    ['--parallel=2'],
    ['--parallel-delay=1'],
    ['--test-worker'],
    ['--pass-with-no-tests'],
    ['--'],
  ]) {
    expect(() => assertManagedWindowsOuterReportOptions(args, {}, '1.4.3')).toThrow();
  }
  for (const env of [
    { BUN_OPTIONS: '--reporter=dots' },
    { bun_options: '--reporter=dots' },
    { BUN_TEST_DRAIN_EVENT_LOOP: '1' },
    { JUNIT_OUTPUT: 'not-used' },
    { KORY_RUN_LIVE_PROVIDER_TESTS: '1' },
  ]) {
    expect(() => assertManagedWindowsOuterReportOptions([], env, '1.4.3')).toThrow();
  }
  expect(() => assertManagedWindowsOuterReportOptions([], {}, '1.3.14')).toThrow();
  const root = mkdtempSync(join(tmpdir(), 'kory-reporter-config-'));
  try {
    expect(() => assertNoManagedWindowsOuterConfig(root)).not.toThrow();
    writeFileSync(join(root, 'bunfig.toml'), '# synthetic config', { flag: 'wx' });
    expect(() => assertNoManagedWindowsOuterConfig(root)).toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('native Windows file suite identity uses the one verified relative spelling', () => {
  expect(windowsOuterSuitePrefix('backend/src/hello.test.ts').toString()).toBe(
    '  <testsuite name="backend\\src\\hello.test.ts" file="backend\\src\\hello.test.ts" ',
  );
  const project = mkdtempSync(join(tmpdir(), 'kory-reporter-suite-path-'));
  try {
    mkdirSync(join(project, 'backend', 'src'), { recursive: true });
    const file = join(project, 'backend', 'src', 'hello.test.ts');
    writeFileSync(file, '// synthetic path fixture', { flag: 'wx' });
    expect(expectedWindowsOuterSuitePrefix(project, file)).toEqual(
      windowsOuterSuitePrefix('backend/src/hello.test.ts'),
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
  for (const path of [
    'C:/backend/src/hello.test.ts',
    'backend/src/../hello.test.ts',
    'backend//src/hello.test.ts',
    'backend/src/./hello.test.ts',
    'backend/src/hello.ts',
    'backend/src/unverified&name.test.ts',
    'backend\\src\\hello.test.ts',
  ]) {
    expect(() => windowsOuterSuitePrefix(path)).toThrow();
  }
});

test('private native report inspection admits only exact stable framing and refuses aliases', () => {
  const raw = mkdtempSync(join(tmpdir(), 'kory-reporter-framing-'));
  const prefix = windowsOuterSuitePrefix('backend/src/hello.test.ts');
  const header =
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<testsuites name="bun test" tests="1" assertions="999" failures="7" skipped="0" time="0.1">\n';
  const footer = '</testsuite>\n</testsuites>\n';
  const syntheticFrame = (suite: string, body = '') => header + suite + '>\n' + body + footer;
  try {
    const root = createWindowsOuterReportRoot(raw, lstatSync(raw, { bigint: true }));
    const report = createWindowsOuterReport(root, prefix);
    expect(inspectWindowsOuterReport(report).state).toBe('missing');
    writeFileSync(report.path, header + prefix.toString('ascii'), { flag: 'wx' });
    const partial = inspectWindowsOuterReport(report);
    expect(partial.state).toBe('incomplete');
    expect(partial.stat).toBeDefined();
    rmSync(report.path);

    for (const suite of [
      '  <testsuite name="backend/src/hello.test.ts" file="backend/src/hello.test.ts" ',
      '  <testsuite name="backend\\src\\foreign.test.ts" file="backend\\src\\foreign.test.ts" ',
      '  <testsuite name="backend\\src\\hello.test.ts" file="backend\\src\\foreign.test.ts" ',
    ]) {
      writeFileSync(report.path, syntheticFrame(suite), { flag: 'wx' });
      const malformed = inspectWindowsOuterReport(report);
      expect(malformed.state).toBe('invalid');
      expect(malformed.stat).toBeDefined();
      rmSync(report.path);
    }
    writeFileSync(report.path, 'synthetic', { flag: 'wx' });
    truncateSync(report.path, 64 * 1024 * 1024 + 1);
    const oversized = inspectWindowsOuterReport(report);
    expect(oversized.state).toBe('invalid');
    expect(oversized.stat).toBeDefined();
    rmSync(report.path);

    // Synthetic framing only: contradictory metrics are never interpreted
    // as status. A native completion witness separately requires the real CLI.
    writeFileSync(report.path, syntheticFrame(prefix.toString(), 'synthetic fixture body\n'), {
      flag: 'wx',
    });
    const first = inspectWindowsOuterReport(report);
    expect(first.state).toBe('complete');
    if (first.state !== 'complete') throw new Error('Expected stable synthetic framing');
    expect(sameCompletedWindowsOuterReport(first, inspectWindowsOuterReport(report))).toBe(true);
    writeFileSync(
      report.path,
      syntheticFrame(prefix.toString(), 'changed synthetic fixture body\n'),
    );
    const changed = inspectWindowsOuterReport(report);
    expect(changed.state).toBe('complete');
    expect(sameCompletedWindowsOuterReport(first, changed)).toBe(false);

    const alias = join(report.directory, 'only-owned-alias.xml');
    linkSync(report.path, alias);
    const linked = inspectWindowsOuterReport(report);
    expect(linked.state).toBe('invalid');
    expect(linked.stat).toBeUndefined();
    expect(removeWindowsOuterReport(report, first.stat)).toBe(false);
    rmSync(alias);
    const final = inspectWindowsOuterReport(report);
    expect(final.state).toBe('complete');
    expect(sameCompletedWindowsOuterReport(first, final)).toBe(false);
    expect(removeWindowsOuterReport(report, windowsOuterReportCleanupSeal(first, final))).toBe(
      true,
    );
    expect(existsSync(report.directory)).toBe(false);

    const stillOwned = createWindowsOuterReport(root, prefix);
    root.active.add(stillOwned.path);
    expect(removeWindowsManagedSuite(root)).toBe(false);
    expect(existsSync(root.suitePath)).toBe(true);
    root.active.delete(stillOwned.path); // No process started in this synthetic fixture.
    expect(removeWindowsOuterReport(stillOwned)).toBe(true);
    expect(removeWindowsManagedSuite(root)).toBe(true);
    expect(existsSync(root.suitePath)).toBe(false);
  } finally {
    // These fixtures own this exact temporary root and never spawn a child.
    rmSync(raw, { recursive: true, force: true });
  }
});

test('final-only report cleanup is bound to the observed file, even without a prior poll', () => {
  const raw = mkdtempSync(join(tmpdir(), 'kory-reporter-final-identity-'));
  try {
    const root = createWindowsOuterReportRoot(raw, lstatSync(raw, { bigint: true }));
    const prefix = windowsOuterSuitePrefix('backend/src/hello.test.ts');
    const report = createWindowsOuterReport(root, prefix);
    const body =
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<testsuites name="bun test" tests="1" assertions="1" failures="0" skipped="0" time="0.1">\n' +
      prefix.toString('ascii') +
      '>\n</testsuite>\n</testsuites>\n';
    writeFileSync(report.path, body, { flag: 'wx' });
    const observed = inspectWindowsOuterReport(report);
    expect(observed.state).toBe('complete');
    if (observed.state !== 'complete') throw new Error('Expected final-only stable frame');
    const seal = windowsOuterReportCleanupSeal(undefined, observed);
    expect(seal).toBe(observed.stat);

    // Leave the actual old file alive at another owned path, so the new
    // destination cannot reuse the old inode while testing the replacement.
    const original = join(report.directory, 'original.xml');
    renameSync(report.path, original);
    writeFileSync(report.path, body, { flag: 'wx' });
    const replacement = inspectWindowsOuterReport(report);
    expect(replacement.state).toBe('complete');
    if (replacement.state !== 'complete') throw new Error('Expected replacement stable frame');
    expect(replacement.stat.ino).not.toBe(observed.stat.ino);
    expect(sameCompletedWindowsOuterReport(observed, replacement)).toBe(false);
    expect(windowsOuterReportCleanupSeal(observed, replacement)).toBe(observed.stat);
    expect(removeWindowsOuterReport(report, seal)).toBe(false);
    expect(removeWindowsOuterReport(report)).toBe(false);
    expect(existsSync(report.path)).toBe(true);
    expect(existsSync(original)).toBe(true);
    rmSync(report.path);
    renameSync(original, report.path);
    const restored = inspectWindowsOuterReport(report);
    expect(restored.state).toBe('complete');
    expect(
      removeWindowsOuterReport(report, windowsOuterReportCleanupSeal(undefined, restored)),
    ).toBe(true);

    // A malformed but stable owned regular file is removable with its actual
    // final seal; its framing can never promote a real exit zero.
    const malformed = createWindowsOuterReport(root, prefix);
    writeFileSync(malformed.path, 'synthetic incomplete frame', { flag: 'wx' });
    const red = inspectWindowsOuterReport(malformed);
    expect(red.state).toBe('incomplete');
    expect(red.stat).toBeDefined();
    expect(removeWindowsOuterReport(malformed)).toBe(false);
    const cleaned = removeWindowsOuterReport(
      malformed,
      windowsOuterReportCleanupSeal(undefined, red),
    );
    expect(cleaned).toBe(true);
    expect(
      reconcileWindowsOuterReport(classifyBackendTestExit(0, null, false, false), false, cleaned)
        .status,
    ).toBe(1);
    expect(removeWindowsManagedSuite(root)).toBe(true);
  } finally {
    rmSync(raw, { recursive: true, force: true });
  }
});

test('empty setup rollback and suite construction refuse a replaced fresh directory identity', () => {
  const parent = mkdtempSync(join(tmpdir(), 'kory-reporter-root-identity-'));
  try {
    const created = mkdtempSync(join(parent, 'fresh-'));
    const observed = lstatSync(created, { bigint: true });
    const original = join(parent, 'original');
    renameSync(created, original);
    mkdirSync(created);
    const replacement = lstatSync(created, { bigint: true });
    expect(replacement.ino).not.toBe(observed.ino);
    expect(() => createWindowsOuterReportRoot(created, observed)).toThrow();
    expect(existsSync(join(created, 'outer-reports'))).toBe(false);
    expect(removeEmptyWindowsOwnedDirectory(created, observed)).toBe(false);
    expect(removeEmptyWindowsOwnedDirectory(created)).toBe(false);
    expect(existsSync(created)).toBe(true);
    expect(existsSync(original)).toBe(true);
    expect(removeEmptyWindowsOwnedDirectory(created, replacement)).toBe(true);
    expect(removeEmptyWindowsOwnedDirectory(original, observed)).toBe(true);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test('private native report and cleanup uncertainty cannot override actual exit status', () => {
  const pass = classifyBackendTestExit(0, null, false, false);
  const failure = classifyBackendTestExit(2, null, false, false);
  const forced = classifyBackendTestExit(0, null, false, true);
  expect(reconcileWindowsOuterReport(pass, true, true)).toEqual(pass);
  expect(reconcileWindowsOuterReport(pass, false, true).status).toBe(1);
  expect(reconcileWindowsOuterReport(pass, true, false).status).toBe(1);
  expect(reconcileWindowsOuterReport(failure, false, false).status).toBe(2);
  expect(reconcileWindowsOuterReport(forced, true, true)).toEqual(forced);
});

test('suite cleanup witnesses expose only the first existing predicate or operation', () => {
  const parent = mkdtempSync(join(tmpdir(), 'kory-reporter-cleanup-checkpoint-'));
  const create = () => {
    const raw = mkdtempSync(join(parent, 'suite-'));
    return createWindowsOuterReportRoot(raw, lstatSync(raw, { bigint: true }));
  };
  try {
    const active = create();
    active.active.add(join(active.container, 'synthetic-not-started'));
    active.cleanupFailed = true;
    expect(removeWindowsManagedSuiteWithWitness(active)).toEqual({
      cleaned: false,
      stage: 'active-direct-child',
      reason: 'condition-false',
    });
    expect(existsSync(active.suitePath)).toBe(true);
    expect(existsSync(active.container)).toBe(true);

    const prior = create();
    prior.cleanupFailed = true;
    expect(removeWindowsManagedSuiteWithWitness(prior)).toEqual({
      cleaned: false,
      stage: 'prior-private-cleanup',
      reason: 'condition-false',
    });
    expect(existsSync(prior.suitePath)).toBe(true);
    expect(existsSync(prior.container)).toBe(true);

    // Both renamed and replacement directories belong only to this synthetic
    // fixture. The actual cleanup must refuse a replaced owner.
    const changed = create();
    const original = join(changed.suitePath, 'synthetic-original');
    renameSync(changed.container, original);
    mkdirSync(changed.container);
    expect(removeWindowsManagedSuiteWithWitness(changed)).toEqual({
      cleaned: false,
      stage: 'initial-owner',
      reason: 'condition-false',
    });
    expect(existsSync(original)).toBe(true);
    expect(existsSync(changed.container)).toBe(true);

    // The existing empty-container rmdir fails before suite recursion on an
    // ordinary synthetic nonempty directory. Nothing is retried or removed.
    const nonempty = create();
    const file = join(nonempty.container, 'synthetic-owned-marker');
    writeFileSync(file, 'Synthetic ordinary directory marker', { flag: 'wx' });
    const refused = removeWindowsManagedSuiteWithWitness(nonempty);
    if (refused.cleaned) throw new Error('Expected nonempty container cleanup refusal');
    expect(refused.stage).toBe('remove-container');
    expect(['ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES', 'EBUSY', 'other-exception']).toContain(
      refused.reason,
    );
    expect(Object.keys(refused).sort()).toEqual(['cleaned', 'reason', 'stage']);
    expect(existsSync(file)).toBe(true);
    expect(existsSync(nonempty.suitePath)).toBe(true);

    const success = create();
    mkdirSync(join(success.suitePath, 'home'));
    writeFileSync(join(success.suitePath, 'home', 'synthetic-owned-marker'), 'Ordinary fixture');
    expect(removeWindowsManagedSuiteWithWitness(success)).toEqual({ cleaned: true });
    expect(existsSync(success.suitePath)).toBe(false);
  } finally {
    // No process or report was started, and the fixture created every entry.
    rmSync(parent, { recursive: true, force: true });
  }
});
