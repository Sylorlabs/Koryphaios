// Synthetic ordinary Bun native outer-reporter diagnostic. Not the production runner.
import { spawn } from 'node:child_process';
import {
  closeSync,
  constants,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const VERSION = '1.4.3';
const TEST_MS = 60000;
const HARD_MS = 180000;
const POST_MS = 5000;
const CLOSE_GRACE_MS = 10000;
const POLL_MS = 50;
const REPORT_LIMIT = 65536;
const OUTPUT_LINE_LIMIT = 8192;
const OUTPUT_TOTAL_LIMIT = 131072;
const XML = Buffer.from('<?xml version="1.0" encoding="UTF-8"?>\n');
const END = Buffer.from('</testsuites>\n');
const ROOT_PREFIX = Buffer.from('<testsuites name="bun test" ');
const METRICS =
  /^<testsuites name="bun test" tests="[0-9]+" assertions="[0-9]+" failures="[0-9]+" skipped="[0-9]+" time="[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?">\n$/u;
const RELATIVE = 'cases/outer.test.ts';
const WINDOWS_RELATIVE = 'cases\\outer.test.ts';
const MARKER = 'KORY_SYNTHETIC_JUNIT:';
const SUMMARY = /^Ran 1 test across 1 file[^\n]*$/u;

const OUTER =
  "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { spawnSync } from 'node:child_process';\nimport { writeSync } from 'node:fs';\n\nconst mode = process.env.KORY_SYNTHETIC_JUNIT_MODE;\nconst marker = (name) => writeSync(1, '\\nKORY_SYNTHETIC_JUNIT:' + name + '\\n');\nconst summary = /(?:^|\\n)Ran 1 test across 1 file[^\\n]*\\n/u;\n\nfunction nested(kind, expected) {\n  const result = spawnSync(\n    process.execPath,\n    ['--no-env-file', 'test', '--timeout', '60000', './nested/' + kind + '.test.ts'],\n    {\n      cwd: process.cwd(),\n      env: process.env,\n      encoding: 'utf8',\n      stdio: ['ignore', 'pipe', 'pipe'],\n      timeout: 15000,\n      killSignal: 'SIGKILL',\n      maxBuffer: 65536,\n    },\n  );\n  assert.equal(result.error, undefined);\n  assert.equal(result.signal, null);\n  assert.equal(result.status, expected);\n  const text = (result.stdout ?? '') + '\\n' + (result.stderr ?? '');\n  assert.match(text, summary);\n  // Only actual benign nested native output, on one ordered pipe. The\n  // supervisor never forwards these bytes to the diagnostic log.\n  writeSync(1, text + '\\n');\n  marker(kind === 'pass' ? 'nested-pass' : 'nested-fail');\n}\n\nif (mode === 'nested-pass' || mode === 'nested-fail') {\n  test('owned nested native results then continued work', async () => {\n    nested('pass', 0);\n    nested('fail', 1);\n    await new Promise((resolve) => setTimeout(resolve, 6500));\n  });\n  test('ordinary outer case after nested output', () => {\n    marker('later-case');\n    if (mode === 'nested-fail') assert.fail('synthetic deliberate outer failure');\n    assert.equal(2 + 2, 4);\n  });\n} else if (mode === 'listener') {\n  test('ordinary node test before finite exit listener', () => assert.equal(2 + 2, 4));\n  process.on('exit', () => {\n    marker('listener-start');\n    const started = performance.now();\n    Bun.sleepSync(6500);\n    assert.ok(performance.now() - started >= 6000);\n    marker('listener-end');\n  });\n} else if (mode === 'missing') {\n  test('ordinary node test without native reporter', () => assert.equal(2 + 2, 4));\n} else {\n  throw new Error('Unexpected synthetic diagnostic mode');\n}\n";
const NESTED_PASS =
  "import { expect, test } from 'bun:test';\ntest('owned native nested pass', () => expect(2 + 2).toBe(4));\n";
const NESTED_FAIL =
  "import { expect, test } from 'bun:test';\ntest('owned native nested failure', () => expect(2 + 2).toBe(5));\n";

class Hold extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function requireFact(condition, code) {
  if (!condition) throw new Hold(code);
}

function invocationAllowed(args, env) {
  return (
    args.length === 0 &&
    !Object.entries(env).some(([name, value]) => {
      const upper = name.toUpperCase();
      return (
        (upper === 'BUN_OPTIONS' && Boolean(value)) ||
        upper.startsWith('BUN_TEST_') ||
        upper.startsWith('JUNIT_')
      );
    })
  );
}

function sameIdentity(a, b) {
  return a.dev === b.dev && a.ino > 0n && a.ino === b.ino;
}

function sameFileObservation(a, b) {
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

function ownedRoot() {
  const raw = mkdtempSync(join(tmpdir(), 'kory-junit-synthetic-'));
  try {
    const before = lstatSync(raw, { bigint: true });
    const path = realpathSync.native(raw);
    const stat = lstatSync(path, { bigint: true });
    requireFact(
      before.isDirectory() &&
        stat.isDirectory() &&
        !before.isSymbolicLink() &&
        !stat.isSymbolicLink() &&
        sameIdentity(before, stat),
      'owned-root-identity',
    );
    return { path, stat, unsettled: false };
  } catch {
    // Only the empty directory just allocated by this call; never recurse when
    // canonical identity could not be established.
    try {
      rmdirSync(raw);
    } catch {
      throw new Hold('empty-root-cleanup');
    }
    throw new Hold('owned-root-identity');
  }
}

function ownedChildDirectory(parent, name) {
  const path = join(parent, name);
  mkdirSync(path, { mode: 0o700, recursive: false });
  const stat = lstatSync(path, { bigint: true });
  requireFact(
    stat.isDirectory() &&
      !stat.isSymbolicLink() &&
      stat.ino > 0n &&
      realpathSync.native(path) === path,
    'owned-subdirectory-identity',
  );
  return path;
}

function requireAbsent(path) {
  try {
    lstatSync(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  throw new Hold('unexpected-existing-path');
}

function createFile(path, content) {
  writeFileSync(path, content, { mode: 0o600, flag: 'wx' });
}

function caseFiles(root, id) {
  const base = ownedChildDirectory(root.path, id);
  const project = ownedChildDirectory(base, 'project');
  const cases = ownedChildDirectory(project, 'cases');
  const nested = ownedChildDirectory(project, 'nested');
  const home = ownedChildDirectory(base, 'home');
  const temp = ownedChildDirectory(base, 'temp');
  const reports = ownedChildDirectory(base, 'outer-report');
  const report = join(reports, 'outer.xml');
  const reportDirectoryStat = lstatSync(reports, { bigint: true });
  requireAbsent(report);
  createFile(
    join(project, 'package.json'),
    '{"name":"kory-owned-junit-fixture","private":true,"type":"module"}\n',
  );
  createFile(join(cases, 'outer.test.ts'), OUTER);
  createFile(join(nested, 'pass.test.ts'), NESTED_PASS);
  createFile(join(nested, 'fail.test.ts'), NESTED_FAIL);
  return { project, home, temp, reports, report, reportDirectoryStat };
}

function childEnvironment(files, mode) {
  const env = {};
  // Only OS bootstrap values, never the ambient auth/profile/provider env.
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT']) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, {
    HOME: files.home,
    USERPROFILE: files.home,
    XDG_CONFIG_HOME: files.home,
    XDG_CACHE_HOME: files.home,
    XDG_DATA_HOME: files.home,
    XDG_STATE_HOME: files.home,
    APPDATA: files.home,
    LOCALAPPDATA: files.home,
    TMP: files.temp,
    TEMP: files.temp,
    TMPDIR: files.temp,
    CI: '1',
    NO_COLOR: '1',
    DO_NOT_TRACK: '1',
    KORY_RUN_LIVE_PROVIDER_TESTS: '0',
    KORY_SYNTHETIC_JUNIT_MODE: mode,
  });
  return env;
}

function readExact(fd, length, position) {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const count = readSync(fd, buffer, offset, length - offset, position + offset);
    if (count === 0) return null;
    offset += count;
  }
  return buffer;
}

function readMetricLine(fd, position) {
  // Only the native numeric root header, not arbitrary element/body content.
  const buffer = Buffer.alloc(256);
  const prefix = readExact(fd, ROOT_PREFIX.length, position);
  if (!prefix?.equals(ROOT_PREFIX)) return null;
  ROOT_PREFIX.copy(buffer);
  for (let i = ROOT_PREFIX.length; i < buffer.length; i++) {
    if (readSync(fd, buffer, i, 1, position + i) !== 1) return null;
    const byte = buffer[i];
    if (byte === 10) return buffer.subarray(0, i + 1);
    if (!/[a-zA-Z0-9 .+\-=>"]/u.test(String.fromCharCode(byte))) return null;
  }
  return null;
}

function suitePrefix(path) {
  return Buffer.from('  <testsuite name="' + path + '" file="' + path + '" ');
}

function observation(state, spelling = null) {
  return { state, spelling };
}

function inspectReport(files) {
  let fd;
  try {
    const directory = lstatSync(files.reports, { bigint: true });
    if (
      !directory.isDirectory() ||
      directory.isSymbolicLink() ||
      !sameIdentity(files.reportDirectoryStat, directory) ||
      realpathSync.native(files.reports) !== files.reports
    ) {
      return observation('invalid');
    }
    let before;
    try {
      before = lstatSync(files.report, { bigint: true });
    } catch (error) {
      if (error?.code === 'ENOENT') return observation('missing');
      return observation('unavailable');
    }
    if (
      !before.isFile() ||
      before.isSymbolicLink() ||
      before.nlink !== 1n ||
      before.ino <= 0n ||
      before.size > BigInt(REPORT_LIMIT) ||
      realpathSync.native(files.report) !== files.report
    ) {
      return observation('invalid');
    }
    fd = openSync(
      files.report,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const opened = fstatSync(fd, { bigint: true });
    if (!sameFileObservation(before, opened)) return observation('unavailable');
    const size = Number(opened.size);
    if (size < XML.length + END.length) return observation('incomplete');

    // Inspect the closing tag first: native creation/writes may still be ongoing.
    const end = readExact(fd, END.length, size - END.length);
    if (!end || !end.equals(END)) return observation('incomplete');
    const xml = readExact(fd, XML.length, 0);
    if (!xml || !xml.equals(XML)) return observation('invalid');
    const metric = readMetricLine(fd, XML.length);
    if (!metric || !METRICS.test(metric.toString('ascii'))) return observation('invalid');
    const slash = suitePrefix(RELATIVE);
    const backslash = suitePrefix(WINDOWS_RELATIVE);
    const prefix = readExact(fd, slash.length, XML.length + metric.length);
    // Both fixed relative spellings are observation candidates only, not an
    // approval of arbitrary paths, and name/file must match byte-for-byte.
    const spelling = prefix?.equals(slash)
      ? 'slash'
      : process.platform === 'win32' && prefix?.equals(backslash)
        ? 'backslash'
        : null;
    if (!spelling) return observation('invalid');
    const after = fstatSync(fd, { bigint: true });
    const afterPath = lstatSync(files.report, { bigint: true });
    const afterDirectory = lstatSync(files.reports, { bigint: true });
    if (
      !sameFileObservation(opened, after) ||
      !sameFileObservation(after, afterPath) ||
      !afterDirectory.isDirectory() ||
      afterDirectory.isSymbolicLink() ||
      !sameIdentity(directory, afterDirectory) ||
      realpathSync.native(files.report) !== files.report ||
      realpathSync.native(files.reports) !== files.reports
    ) {
      return observation('unavailable');
    }
    return observation('complete', spelling);
  } catch {
    // Windows may temporarily deny open while Bun writes. No admission now;
    // final settled inspection after the actual close still has to succeed.
    return observation('unavailable');
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function makeConsoleObserver(started) {
  let tail = '';
  let overflow = false;
  let nativeSummaries = 0;
  let bytesSeen = 0;
  const events = Object.create(null);
  return {
    feed(chunk) {
      if (overflow) return;
      bytesSeen += chunk.length;
      if (bytesSeen > OUTPUT_TOTAL_LIMIT) {
        overflow = true;
        tail = '';
        return;
      }
      tail += chunk.toString('utf8');
      let next;
      while ((next = tail.indexOf('\n')) !== -1) {
        const line = tail.slice(0, next).replace(/\r$/u, '');
        tail = tail.slice(next + 1);
        if (line.length > OUTPUT_LINE_LIMIT) {
          overflow = true;
          return;
        }
        if (SUMMARY.test(line)) nativeSummaries++;
        if (line.startsWith(MARKER)) {
          const name = line.slice(MARKER.length);
          if (
            ![
              'nested-pass',
              'nested-fail',
              'later-case',
              'listener-start',
              'listener-end',
            ].includes(name) ||
            events[name]
          ) {
            overflow = true;
            return;
          }
          events[name] = { elapsed: performance.now() - started, nativeSummaries };
        }
      }
      if (tail.length > OUTPUT_LINE_LIMIT) overflow = true;
    },
    snapshot() {
      return { nativeSummaries, events, overflow };
    },
  };
}

function classify(code, signal, hard, post, report, spawnError) {
  if (hard || post || spawnError || report !== 'complete') return 1;
  if (typeof code !== 'number') return 1;
  return signal === null ? code : 1;
}

function runCase(root, id, mode, policy) {
  const files = caseFiles(root, id);
  const args = ['--no-env-file', 'test', '--timeout', String(TEST_MS)];
  if (policy !== 'missing') args.push('--reporter=junit', '--reporter-outfile=' + files.report);
  args.push('./cases/outer.test.ts');
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: files.project,
      env: childEnvironment(files, mode),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    root.unsettled = true;
    const stdout = makeConsoleObserver(started);
    let closed = false;
    let settled = false;
    let spawnError = !child.stdout || !child.stderr;
    let hard = false;
    let post = false;
    let postAccepted = false;
    let observed = null;
    let firstAliveReportAt = null;
    let firstReportAt = null;
    let postAt = null;
    let invalid = false;
    let postTimer;
    let graceTimer;
    let pollTimer;
    let hardTimer;

    function failUnsettled() {
      if (settled || closed) return;
      settled = true;
      clearInterval(pollTimer);
      clearTimeout(postTimer);
      // Keep the original absolute hard kill pending if it has not fired.
      // Do not remove files or unref an unclosed child.
      reject(new Hold('owned-child-close-unobserved'));
    }

    function killOwned(kind) {
      if (closed) return;
      let accepted = false;
      if (child.exitCode === null && child.signalCode === null) {
        try {
          accepted = child.kill('SIGKILL');
        } catch {}
      }
      if (kind === 'post') postAccepted = accepted;
      if (kind === 'hard' && !graceTimer) graceTimer = setTimeout(failUnsettled, CLOSE_GRACE_MS);
    }

    function observe(arm) {
      let next;
      try {
        next = inspectReport(files);
      } catch {
        // A descriptor close error is not a valid observation.
        next = observation('invalid');
      }
      if (next.state === 'invalid') invalid = true;
      if (invalid || next.state !== 'complete') return;
      if (observed && observed.spelling !== next.spelling) {
        invalid = true;
        return;
      }
      observed = next;
      if (firstReportAt !== null) return;
      firstReportAt = performance.now() - started;
      if (!closed && child.exitCode === null && child.signalCode === null) {
        firstAliveReportAt = firstReportAt;
        if (arm && policy === 'enforce') {
          postTimer = setTimeout(() => {
            post = true;
            postAt = performance.now() - started;
            killOwned('post');
          }, POST_MS);
        }
      }
    }

    child.once('error', () => {
      spawnError = true;
    });
    hardTimer = setTimeout(
      () => {
        hard = true;
        killOwned('hard');
      },
      Math.max(0, HARD_MS - (performance.now() - started)),
    );
    pollTimer = setInterval(() => observe(true), POLL_MS);
    // stderr is drained without retaining or printing body/error output.
    child.stdout?.on('data', (chunk) => stdout.feed(chunk));
    child.stderr?.on('data', () => {});

    child.once('close', (code, signal) => {
      closed = true;
      root.unsettled = false;
      clearInterval(pollTimer);
      clearTimeout(hardTimer);
      clearTimeout(postTimer);
      clearTimeout(graceTimer);
      observe(false);
      let final;
      try {
        final = inspectReport(files);
      } catch {
        final = observation('invalid');
      }
      if (invalid || (observed && final.spelling !== observed.spelling)) {
        final = observation('invalid');
      }
      if (settled) return;
      settled = true;
      const output = stdout.snapshot();
      resolve({
        id,
        code,
        signal,
        spawnError,
        status:
          policy === 'observe-only'
            ? null
            : classify(code, signal, hard, post, final.state, spawnError),
        report: final.state,
        spelling: final.spelling,
        firstReportAt,
        firstAliveReportAt,
        postAt,
        post,
        postAccepted,
        hard,
        elapsed: performance.now() - started,
        ...output,
      });
    });
  });
}

function negativeControls(root) {
  const files = caseFiles(root, 'framing-negatives');
  requireFact(invocationAllowed([], {}), 'invocation-baseline');
  for (const args of [
    ['--reporter=junit'],
    ['--reporter-outfile', 'not-used'],
    ['--reporter-outfile=not-used'],
    ['--watch'],
  ]) {
    requireFact(!invocationAllowed(args, {}), 'reporter-argument-conflict');
  }
  requireFact(!invocationAllowed([], { BUN_OPTIONS: '--reporter=junit' }), 'reporter-env-conflict');
  requireFact(!invocationAllowed([], { BUN_TEST_DRAIN_EVENT_LOOP: '1' }), 'drain-env-conflict');
  requireFact(!invocationAllowed([], { JUNIT_OUTPUT: 'not-used' }), 'junit-env-conflict');
  requireFact(inspectReport(files).state === 'missing', 'missing-report-negative');

  const rootLine =
    '<testsuites name="bun test" tests="1" assertions="1" failures="0" skipped="0" time="0.1">\n';
  const prefix = XML.toString('ascii') + rootLine;
  createFile(files.report, prefix + '  <testsuite name="cases/outer.test.ts"');
  requireFact(inspectReport(files).state === 'incomplete', 'partial-report-negative');
  rmSync(files.report);

  createFile(
    files.report,
    prefix +
      '  <testsuite name="cases/foreign.test.ts" file="cases/foreign.test.ts" >\n' +
      END.toString('ascii'),
  );
  requireFact(inspectReport(files).state === 'invalid', 'foreign-suite-negative');
  rmSync(files.report);
  createFile(
    files.report,
    prefix +
      '  <testsuite name="cases/outer.test.ts" file="cases/foreign.test.ts" >\n' +
      END.toString('ascii'),
  );
  requireFact(inspectReport(files).state === 'invalid', 'mismatched-suite-negative');
  rmSync(files.report);
  createFile(files.report, Buffer.alloc(REPORT_LIMIT + 1, 32));
  requireFact(inspectReport(files).state === 'invalid', 'oversized-report-negative');
  rmSync(files.report);

  // Fixed synthetic framing, never a positive native report proof.
  const alias = join(files.reports, 'alias.xml');
  createFile(
    alias,
    prefix + suitePrefix(RELATIVE).toString('ascii') + '>\n' + END.toString('ascii'),
  );
  linkSync(alias, files.report);
  requireFact(inspectReport(files).state === 'invalid', 'hardlink-report-negative');
  rmSync(files.report);
  rmSync(alias);
  mkdirSync(files.report);
  requireFact(inspectReport(files).state === 'invalid', 'nonfile-report-negative');
  rmdirSync(files.report);
  requireAbsent(files.report);
  requireFact(
    classify(0, null, true, false, 'complete', false) !== 0,
    'hard-classification-negative',
  );
  requireFact(
    classify(0, null, false, true, 'complete', false) !== 0,
    'post-classification-negative',
  );
  requireFact(
    classify(9, null, false, false, 'complete', false) === 9,
    'ordinary-exit-classification',
  );
}

function normalResult(result, expected) {
  requireFact(
    !result.spawnError &&
      !result.overflow &&
      !result.hard &&
      !result.post &&
      result.code === expected &&
      result.signal === null &&
      result.status === expected &&
      result.report === 'complete' &&
      result.firstReportAt !== null &&
      result.spelling !== null,
    'native-normal-result',
  );
}

function nestedResult(result, expected) {
  normalResult(result, expected);
  const { events } = result;
  requireFact(
    events['nested-pass']?.nativeSummaries === 1 &&
      events['nested-fail']?.nativeSummaries === 2 &&
      events['later-case']?.nativeSummaries === 2 &&
      events['later-case'].elapsed - events['nested-fail'].elapsed >= POST_MS &&
      result.firstReportAt >= events['later-case'].elapsed,
    'nested-output-provenance',
  );
}

function listenerCalibration(result) {
  requireFact(
    !result.spawnError &&
      !result.overflow &&
      !result.hard &&
      !result.post &&
      result.code === 0 &&
      result.signal === null &&
      result.status === null &&
      result.report === 'complete' &&
      result.spelling !== null,
    'native-listener-calibration-result',
  );
  const start = result.events['listener-start'];
  const end = result.events['listener-end'];
  requireFact(
    start &&
      end &&
      result.firstAliveReportAt !== null &&
      end.elapsed - start.elapsed >= POST_MS &&
      result.firstAliveReportAt < end.elapsed,
    'finite-listener-not-observed',
  );
}

function listenerRecovery(result) {
  const start = result.events['listener-start'];
  requireFact(
    !result.spawnError &&
      !result.overflow &&
      !result.hard &&
      result.post &&
      result.postAccepted &&
      result.report === 'complete' &&
      result.firstAliveReportAt !== null &&
      result.postAt !== null &&
      result.postAt - result.firstAliveReportAt >= POST_MS &&
      start &&
      result.postAt >= start.elapsed &&
      !result.events['listener-end'] &&
      (result.code !== 0 || result.signal !== null) &&
      result.status !== 0,
    'native-post-report-recovery',
  );
}

function removeOwnedRoot(root) {
  requireFact(!root.unsettled, 'owned-child-close-unobserved');
  const current = lstatSync(root.path, { bigint: true });
  requireFact(
    current.isDirectory() &&
      !current.isSymbolicLink() &&
      sameIdentity(root.stat, current) &&
      realpathSync.native(root.path) === root.path,
    'cleanup-root-identity',
  );
  rmSync(root.path, { recursive: true, force: false, maxRetries: 5, retryDelay: 100 });
  requireAbsent(root.path);
}

async function main() {
  requireFact(Bun.version === VERSION && process.platform === 'win32', 'runtime-or-platform');
  requireFact(invocationAllowed(process.argv.slice(2), process.env), 'ambient-reporter-conflict');
  const root = ownedRoot();
  let receipts;
  try {
    negativeControls(root);
    const pass = await runCase(root, 'nested-pass', 'nested-pass', 'enforce');
    nestedResult(pass, 0);
    const fail = await runCase(root, 'nested-fail', 'nested-fail', 'enforce');
    nestedResult(fail, 1);
    const missing = await runCase(root, 'missing', 'missing', 'missing');
    requireFact(
      !missing.spawnError &&
        !missing.overflow &&
        !missing.hard &&
        !missing.post &&
        missing.code === 0 &&
        missing.signal === null &&
        missing.report === 'missing' &&
        missing.firstReportAt === null &&
        missing.status !== 0,
      'native-missing-report-false-green',
    );
    // Calibration is not the recovery classifier: keep the real hard cap but
    // allow this controlled finite listener to finish and witness both ends.
    const calibration = await runCase(root, 'listener-calibration', 'listener', 'observe-only');
    listenerCalibration(calibration);
    const recovery = await runCase(root, 'listener-recovery', 'listener', 'enforce');
    listenerRecovery(recovery);
    requireFact(
      [fail, calibration, recovery].every((row) => row.spelling === pass.spelling),
      'inconsistent-native-suite-spelling',
    );
    receipts = {
      nativeSuiteSpelling: pass.spelling,
      nestedPass: {
        status: pass.status,
        childStatus: pass.code,
        gapMs: Math.round(pass.events['later-case'].elapsed - pass.events['nested-fail'].elapsed),
      },
      nestedFailure: {
        status: fail.status,
        childStatus: fail.code,
        gapMs: Math.round(fail.events['later-case'].elapsed - fail.events['nested-fail'].elapsed),
      },
      missingReporter: { status: missing.status, childStatus: missing.code },
      finiteExitListener: {
        classifierStatus: 'not-applied',
        observedMs: Math.round(
          calibration.events['listener-end'].elapsed - calibration.events['listener-start'].elapsed,
        ),
      },
      enforcedRecovery: {
        status: recovery.status,
        sinceReportMs: Math.round(recovery.postAt - recovery.firstAliveReportAt),
        ownedKillAccepted: recovery.postAccepted,
      },
    };
  } finally {
    // No successful receipt exists until strict removal is actually verified.
    removeOwnedRoot(root);
  }
  console.log(JSON.stringify({ ...receipts, cleanup: 'verified', scope: 'synthetic-only' }));
}

main().catch((error) => {
  // Never print raw exceptions, arbitrary child output, paths or report bytes.
  console.error(
    'Synthetic outer JUnit diagnostic HOLD: ' +
      (error instanceof Hold ? error.code : 'unclassified-io-or-runtime'),
  );
  process.exitCode = 1;
});
