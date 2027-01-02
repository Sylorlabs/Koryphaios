#!/usr/bin/env bun
/**
 * Cross-platform isolated backend test runner.
 *
 * Each test file runs in its own Bun process with a fresh SQLite database and
 * disposable home in closed-transport mode, so both database and filesystem
 * state stay isolated. Keeping them under one temporary directory lets SQLite
 * create its WAL/SHM sidecars safely and enables complete cleanup.
 * Watch and aggregate-coverage commands use --single-process, but still run
 * against one disposable database instead of the application database. Full
 * runs execute files in parallel with a bounded worker count (`--concurrency
 * <n>` or KORY_TEST_CONCURRENCY; default leaves one CPU free, max 6).
 *
 * Replaces the bash-only `test-backend-isolated.sh` so `bun run test:core`
 * works on macOS, Windows, and Linux without requiring bash.
 *
 * Isolated runtime setup: explicitly prefix a focused invocation with
 * BUN_INSTALL_CACHE_DIR, PLAYWRIGHT_BROWSERS_PATH, DEVELOPER_DIR, SDKROOT, and, when
 * real local Docker fixtures are intended, KORY_DOCKER_HOST. Relative paths
 * resolve from the caller's cwd; shell-expand home paths before invoking this
 * script. Unset selectors stay unset (no host HOME lookup); invalid asset
 * directories and Docker sockets fail before launch. Native iOS simulator
 * selections may be forwarded via KORY_IOS_EVAL_IPHONE_UDID and
 * KORY_IOS_EVAL_IPAD_UDID, each validated before launching tests. Explicit
 * KORY_IOS_EVAL_NATIVE_TESTS=1 opts into real XCUITest control runs.
 * PLAYWRIGHT_BROWSERS_PATH=0 is unsupported: supply an existing browser
 * directory instead. HOME, XDG roots, credentials, and temp remain disposable.
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { availableParallelism, tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { canonicalizePath } from '../backend/src/runtime/platform';

const PROJECT_ROOT = join(import.meta.dir, '..');
const BACKEND_DIR = join(PROJECT_ROOT, 'backend');
const BACKEND_TEST_TIMEOUT_MS = 60_000;
/** Hard kill for one spawned test file. `bun test --timeout` bounds each test
 * but not a hung process (open handle after the last test): without this a
 * single wedged file stalls the whole suite until the job timeout, which is
 * what repeatedly cancelled the Windows cross-platform job. */
const BACKEND_FILE_HARD_TIMEOUT_MS = 180_000;
/** A file slower than this is called out so slow tiers stay visible. */
const SLOW_FILE_WARN_MS = 30_000;
/** Upper bound on backend test files running at the same time. Each file still
 * gets its own process and disposable database; overlap hides Bun startup and
 * I/O waits across files. */
const MAX_CONCURRENCY = 6;
/** Bun test flags that consume the following argument. Their value must stay a
 * runner argument even when it happens to end in `.test.ts`. */
const BUN_VALUE_FLAGS = new Set([
  '--test-name-pattern',
  '--timeout',
  '--preload',
  '--config',
  '--max-concurrency',
  '--rerun-each',
  '--filter',
  '--coverage-reporter',
  '--coverage-dir',
  '--coverage-threshold',
]);
const LIVE_PROVIDER_TEST_FLAG = 'KORY_RUN_LIVE_PROVIDER_TESTS';
const ASSET_DIRECTORY_ENV = [
  'BUN_INSTALL_CACHE_DIR',
  'PLAYWRIGHT_BROWSERS_PATH',
  'DEVELOPER_DIR',
  'SDKROOT',
] as const;
const DOCKER_HOST_SELECTOR = 'KORY_DOCKER_HOST';
const IOS_DEVICE_SELECTORS = ['KORY_IOS_EVAL_IPHONE_UDID', 'KORY_IOS_EVAL_IPAD_UDID'] as const;
const IOS_NATIVE_TESTS_FLAG = 'KORY_IOS_EVAL_NATIVE_TESTS';
const IOS_SIMULATOR_UDID = /^[A-Fa-f0-9]{8}(?:-[A-Fa-f0-9]{4}){3}-[A-Fa-f0-9]{12}$/u;
const SAFE_HOST_ENV = new Set([
  'PATH',
  'PATHEXT',
  'SystemRoot',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'CI',
  'TERM',
  'COLORTERM',
  'FORCE_COLOR',
  'NO_COLOR',
]);

function setDisposableTestHome(
  env: Record<string, string | undefined>,
  isolatedHome: string,
): void {
  env.HOME = isolatedHome;
  env.USER = 'kory-test';
  env.USERNAME = 'kory-test';
  env.LOGNAME = 'kory-test';
  env.USERPROFILE = isolatedHome;
  env.TMPDIR = join(isolatedHome, 'tmp');
  env.TEMP = join(isolatedHome, 'tmp');
  env.TMP = join(isolatedHome, 'tmp');
  env.XDG_CONFIG_HOME = join(isolatedHome, '.config');
  env.XDG_DATA_HOME = join(isolatedHome, '.local', 'share');
  env.XDG_CACHE_HOME = join(isolatedHome, '.cache');
  env.APPDATA = join(isolatedHome, 'AppData', 'Roaming');
  env.LOCALAPPDATA = join(isolatedHome, 'AppData', 'Local');
  env.KORYPHAIOS_DATA_DIR = join(isolatedHome, '.koryphaios');
  env.KORYPHAIOS_SKILLS_HOME = join(isolatedHome, '.koryphaios', 'skills');
  env.KORYPHAIOS_WORKFLOWS_HOME = join(isolatedHome, '.koryphaios', 'workflows');
  env.PROJECT_ROOT = join(isolatedHome, 'project');
  env.LOG_DIR = join(isolatedHome, '.koryphaios', 'logs');
}

/** Build the environment used by the default core gate. Closed-transport is
 * the default: ambient provider secrets, endpoints, CLI accounts, and live
 * opt-ins never cross into a test process. A live provider run requires the
 * explicit KORY_RUN_LIVE_PROVIDER_TESTS=1 boundary and is not part of core. */
export function createIsolatedTestEnvironment(
  source: NodeJS.ProcessEnv,
  isolatedHome: string,
): Record<string, string | undefined> {
  const allowLiveProviders = source[LIVE_PROVIDER_TEST_FLAG] === '1';
  const env: Record<string, string | undefined> = {};

  if (allowLiveProviders) {
    Object.assign(env, source);
  } else {
    for (const name of SAFE_HOST_ENV) {
      if (source[name] !== undefined) {
        env[name] = source[name];
      }
    }
    for (const name of ASSET_DIRECTORY_ENV) {
      const value = source[name];
      if (!Object.prototype.hasOwnProperty.call(source, name) || value === undefined) continue;
      if (name === 'PLAYWRIGHT_BROWSERS_PATH' && value === '0') {
        throw new Error(
          'PLAYWRIGHT_BROWSERS_PATH=0 (hermetic mode) is not supported by the isolated runner; supply an existing browser directory instead.',
        );
      }
      const invalidPath = `${name} must name an existing directory; shell-expand home paths before invoking the isolated runner.`;
      if (!value.trim() || /[\x00-\x1f\x7f]/.test(value)) throw new Error(invalidPath);
      try {
        // Freeze caller-relative paths before runBackendTests changes cwd.
        const directory = canonicalizePath(resolve(value));
        if (!statSync(directory).isDirectory()) throw new Error(invalidPath);
        if (
          name === 'SDKROOT' &&
          (!/^MacOSX.*\.sdk$/u.test(basename(directory)) ||
            !existsSync(join(directory, 'SDKSettings.json')))
        ) {
          throw new Error(invalidPath);
        }
        env[name] = directory;
      } catch {
        // Never silently fall back to HOME/default assets after a bad selector.
        throw new Error(invalidPath);
      }
    }
    for (const name of IOS_DEVICE_SELECTORS) {
      const value = source[name];
      if (value === undefined) continue;
      if (!IOS_SIMULATOR_UDID.test(value)) {
        throw new Error(`${name} must be a valid explicit simulator UDID`);
      }
      env[name] = value;
    }
    const nativeIOSSelection = source[IOS_NATIVE_TESTS_FLAG];
    if (nativeIOSSelection !== undefined) {
      if (nativeIOSSelection !== '0' && nativeIOSSelection !== '1') {
        throw new Error('KORY_IOS_EVAL_NATIVE_TESTS must be 0 or 1');
      }
      env[IOS_NATIVE_TESTS_FLAG] = nativeIOSSelection;
    }
    const dockerHost = source[DOCKER_HOST_SELECTOR];
    if (dockerHost !== undefined) {
      const invalidDockerHost =
        'KORY_DOCKER_HOST must name an existing local Unix socket using unix://; shell-expand paths before invoking the isolated runner.';
      if (!dockerHost.trim() || /[\x00-\x1f\x7f\s]/.test(dockerHost)) {
        throw new Error(invalidDockerHost);
      }
      const prefix = 'unix://';
      if (!dockerHost.startsWith(prefix)) throw new Error(invalidDockerHost);
      try {
        // macOS realpath cannot canonicalize a live Unix socket (EOPNOTSUPP),
        // so validate the resolved lexical path and let Docker open the socket.
        const socketPath = resolve(dockerHost.slice(prefix.length));
        if (!statSync(socketPath).isSocket()) throw new Error(invalidDockerHost);
        env.DOCKER_HOST = `${prefix}${socketPath}`;
      } catch {
        throw new Error(invalidDockerHost);
      }
    }
    env[LIVE_PROVIDER_TEST_FLAG] = '0';
    env.KORY_LIVE_PROVIDER_TESTS = '0';
    env.KORY_LIVE_CLAUDE = '0';
    env.KORY_DISABLE_CLI_AUTODETECT = '1';
    env.AWS_EC2_METADATA_DISABLED = 'true';
    setDisposableTestHome(env, isolatedHome);
  }

  env.NODE_ENV = 'test';
  env.SESSION_TOKEN_SECRET = 'test_only_not_for_production_aaaaaaaaaa';
  env.KORYPHAIOS_KMS_PASSPHRASE = 'test_only_kms_passphrase_not_for_production';
  return env;
}

/** Reuse the preflight-validated transport/asset environment, but give each
 * closed-transport file its own filesystem state as well as its own database. */
export function createIsolatedBackendFileContext(
  suiteRoot: string,
  testIndex: number,
  baseEnv: Record<string, string | undefined>,
): { env: Record<string, string | undefined>; databaseUrl: string } {
  if (!Number.isSafeInteger(testIndex) || testIndex < 1) {
    throw new Error('Backend test file index must be a positive integer');
  }
  const env = { ...baseEnv };
  if (env[LIVE_PROVIDER_TEST_FLAG] !== '1') {
    const home = join(suiteRoot, 'home', String(testIndex));
    mkdirSync(join(home, 'tmp'), { recursive: true });
    mkdirSync(join(home, 'project'), { recursive: true });
    setDisposableTestHome(env, home);
  }
  return { env, databaseUrl: `sqlite:${join(suiteRoot, 'db', `${testIndex}.db`)}` };
}

function gatherTestFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      gatherTestFiles(full, acc);
    } else if (entry.endsWith('.test.ts')) {
      acc.push(full);
    }
  }
  return acc;
}

const MAX_CAPTURED_OUTPUT_BYTES = 64 * 1024 * 1024;

/** A displayed zero-failure summary cannot override a killed process. */
export function classifyBackendTestExit(
  code: number | null,
  signal: NodeJS.Signals | null,
  timedOut: boolean,
  hungAfterSummary: boolean,
): { status: number; diagnostic: string } {
  if (timedOut)
    return {
      status: 1,
      diagnostic: `Hard timeout: killed the test process after ${BACKEND_FILE_HARD_TIMEOUT_MS / 1000}s.\n`,
    };
  if (hungAfterSummary)
    return {
      status: 1,
      diagnostic:
        'Test process did not exit after its summary; terminated the hung child. Not release-green.\n',
    };
  if (signal !== null || code === null)
    return {
      status: 1,
      diagnostic: `Test process terminated without a normal exit (${signal ?? 'unknown signal'}).\n`,
    };
  return { status: code, diagnostic: '' };
}

interface BackendTestRunResult {
  status: number;
  output: string;
}

function runBackendTests(
  env: Record<string, string | undefined>,
  databaseUrl: string,
  testArguments: string[],
  testTargets: string[],
  /** Stream output live (single-process watch) instead of capturing it. */
  captureOutput = true,
): Promise<BackendTestRunResult> {
  // Capture per-file output instead of inheriting it: a flake is only
  // actionable if the failing file's assertion detail survives the scroll past
  // hundreds of files. The caller echoes it and persists it on failure.
  return new Promise((resolvePromise) => {
    const child = spawn(
      process.execPath,
      [
        '--no-env-file',
        'test',
        '--timeout',
        String(BACKEND_TEST_TIMEOUT_MS),
        '--preload',
        './backend/src/__tests__/setup-db.ts',
        ...testArguments,
        ...testTargets,
      ],
      {
        cwd: PROJECT_ROOT,
        env: { ...env, DATABASE_URL: databaseUrl },
        stdio: [captureOutput ? 'ignore' : 'inherit', 'pipe', 'pipe'],
      },
    );
    const chunks: Buffer[] = [];
    let capturedBytes = 0;
    let outputTail = '';
    let summaryTimer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    let hungAfterSummary = false;
    const forward = (chunk: Buffer, sink: NodeJS.WriteStream) => {
      if (!captureOutput) {
        sink.write(chunk);
        return;
      }
      // A completed summary does not prove that the test process shut down.
      // Only noninteractive Windows file runs use the shorter hang backstop.
      // Continue observing the bounded tail after the captured output cap.
      if (process.platform === 'win32') {
        outputTail = (outputTail + chunk.toString()).slice(-8192);
        if (!summaryTimer && /(?:^|\n)Ran \d+ tests? across \d+ files?[^\n]*\n/u.test(outputTail)) {
          summaryTimer = setTimeout(() => {
            hungAfterSummary = true;
            try {
              child.kill('SIGKILL');
            } catch {
              /* already exited */
            }
          }, 5_000);
          summaryTimer.unref?.();
        }
      }
      if (capturedBytes >= MAX_CAPTURED_OUTPUT_BYTES) return;
      const remaining = MAX_CAPTURED_OUTPUT_BYTES - capturedBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      chunks.push(slice);
      capturedBytes += slice.length;
    };
    child.stdout?.on('data', (chunk: Buffer) => forward(chunk, process.stdout));
    child.stderr?.on('data', (chunk: Buffer) => forward(chunk, process.stderr));
    const hardTimeout = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // The process already exited.
      }
    }, BACKEND_FILE_HARD_TIMEOUT_MS);
    child.once('error', (error) => {
      clearTimeout(hardTimeout);
      if (summaryTimer) clearTimeout(summaryTimer);
      resolvePromise({
        status: 1,
        output: `Failed to start backend test process: ${error.message}`,
      });
    });
    child.once('close', (code, signal) => {
      clearTimeout(hardTimeout);
      if (summaryTimer) clearTimeout(summaryTimer);
      const result = classifyBackendTestExit(code, signal, timedOut, hungAfterSummary);
      if (!captureOutput) {
        if (result.diagnostic) process.stderr.write(result.diagnostic);
        resolvePromise({ status: result.status, output: '' });
        return;
      }
      resolvePromise({
        status: result.status,
        output: `${Buffer.concat(chunks).toString()}${result.diagnostic}`,
      });
    });
  });
}

function resolveBackendTestPath(value: string | undefined, flag: string, root: string): string {
  if (!value || value.startsWith('-')) throw new Error(`${flag} requires a backend test path`);
  const backendRoot = join(root, 'backend');
  const candidates = [resolve(root, value)];
  const fromCwd = resolve(process.cwd(), value);
  if (!candidates.includes(fromCwd)) candidates.push(fromCwd);
  for (const candidate of candidates) {
    const backendRelative = relative(backendRoot, candidate);
    const insideBackend =
      !isAbsolute(backendRelative) &&
      backendRelative !== '..' &&
      !backendRelative.startsWith(`..${sep}`);
    if (!insideBackend || !candidate.endsWith('.test.ts')) continue;
    if (!statSync(candidate).isFile()) throw new Error(`Not a test file: ${value}`);
    return candidate;
  }
  throw new Error(`${flag} must name a .test.ts file inside backend`);
}

/** Default file concurrency: leave one core for the shell and test children. */
export function defaultTestConcurrency(cpus: number = availableParallelism()): number {
  if (cpus <= 1) return 1;
  return Math.max(2, Math.min(MAX_CONCURRENCY, cpus - 1));
}

function parseConcurrency(raw: string | undefined): number {
  if (!raw || !/^[1-9]\d*$/u.test(raw)) {
    throw new Error('--concurrency requires a positive integer');
  }
  return Number(raw);
}

/** Explicit file selection keeps focused runs on the same database/credential
 * boundary as CI. `--file <path>`, `--file=<path>`, and a bare backend
 * `.test.ts` path are all accepted; bare Bun path filters are never appended
 * to every file. */
export function parseTestSelection(args: string[], root = PROJECT_ROOT) {
  const files: string[] = [];
  const runnerArguments: string[] = [];
  let concurrency: number | undefined;
  const addFile = (value: string | undefined, flag = '--file') => {
    const path = resolveBackendTestPath(value, flag, root);
    if (!files.includes(path)) files.push(path);
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--file') {
      addFile(args[++i]);
      continue;
    }
    if (arg.startsWith('--file=')) {
      addFile(arg.slice('--file='.length));
      continue;
    }
    if (arg === '--concurrency' || arg.startsWith('--concurrency=')) {
      concurrency = parseConcurrency(
        arg === '--concurrency' ? args[++i] : arg.slice('--concurrency='.length),
      );
      continue;
    }
    if (BUN_VALUE_FLAGS.has(arg)) {
      runnerArguments.push(arg);
      if (i + 1 < args.length) runnerArguments.push(args[++i]!);
      continue;
    }
    if (!arg.startsWith('-') && arg.endsWith('.test.ts')) {
      addFile(arg, 'Test path');
      continue;
    }
    runnerArguments.push(arg);
  }
  return { files, runnerArguments, concurrency };
}

async function main() {
  const {
    files: selectedFiles,
    runnerArguments,
    concurrency,
  } = parseTestSelection(process.argv.slice(2));
  const singleProcess = runnerArguments.includes('--single-process');
  const testArguments = runnerArguments.filter((argument) => argument !== '--single-process');
  const envConcurrency = process.env.KORY_TEST_CONCURRENCY;
  const concurrencyLimit =
    concurrency ??
    (envConcurrency !== undefined && envConcurrency !== ''
      ? parseConcurrency(envConcurrency)
      : defaultTestConcurrency());
  const testDbDir = mkdtempSync(join(tmpdir(), 'kory-test-'));
  const testHome = join(testDbDir, 'home');
  let exitCode = 0;

  try {
    mkdirSync(join(testHome, 'tmp'), { recursive: true });
    mkdirSync(join(testHome, 'project'), { recursive: true });
    const env = createIsolatedTestEnvironment(process.env, testHome);
    if (singleProcess) {
      console.log('Testing backend in one process with a disposable database');
      const result = await runBackendTests(
        env,
        `sqlite:${join(testDbDir, 'db', 'suite.db')}`,
        testArguments,
        selectedFiles.length ? selectedFiles : [BACKEND_DIR],
        false,
      );
      exitCode = result.status;
      process.exitCode = exitCode;
      return;
    }

    const searchRoots = [
      join(BACKEND_DIR, '__tests__'),
      join(BACKEND_DIR, 'src'),
      join(BACKEND_DIR, 'test'),
    ];

    const testFiles: string[] = [...selectedFiles];
    for (const root of selectedFiles.length ? [] : searchRoots) {
      try {
        gatherTestFiles(root, testFiles);
      } catch {
        // directory may not exist
      }
    }

    // Sort for deterministic ordering (matches `sort -z` in the old bash script).
    testFiles.sort();

    if (testFiles.length === 0) throw new Error('No backend tests selected');
    const failedFiles: string[] = [];
    const durations: Array<{ display: string; ms: number }> = [];
    const failureLogDir = join(PROJECT_ROOT, 'backend', '.test-logs');
    const workerCount = Math.max(1, Math.min(concurrencyLimit, testFiles.length));
    if (workerCount > 1) {
      console.log(`Testing ${testFiles.length} backend files with concurrency ${workerCount}`);
    }
    let nextFileIndex = 0;
    const runOneFile = async (testFile: string, testIndex: number) => {
      const display = relative(PROJECT_ROOT, testFile).split(sep).join('/');
      const startedAt = Date.now();
      const fileContext = createIsolatedBackendFileContext(testDbDir, testIndex, env);
      const result = await runBackendTests(
        fileContext.env,
        fileContext.databaseUrl,
        testArguments,
        [testFile],
      );
      const elapsedMs = Date.now() - startedAt;
      durations.push({ display, ms: elapsedMs });
      let block = `Testing ${display}\n${result.output}`;
      if (!block.endsWith('\n')) block += '\n';
      if (elapsedMs > SLOW_FILE_WARN_MS) {
        block += `  (slow: ${(elapsedMs / 1000).toFixed(1)}s)\n`;
      }
      // Use the same console sink as the summary: mixing console.log with a
      // buffered process.stdout.write let the summary splice into a block.
      console.log(block.endsWith('\n') ? block.slice(0, -1) : block);

      if (result.status !== 0) {
        failedFiles.push(display);
        exitCode = result.status;
        // Persist the assertion detail. Without this a flake is reported by
        // filename only, which is not enough to tell a timeout apart from a
        // real regression the next time it happens.
        mkdirSync(failureLogDir, { recursive: true });
        const logPath = join(failureLogDir, `${display.replaceAll('/', '__')}.log`);
        writeFileSync(
          logPath,
          `command: bun test ${testArguments.join(' ')} ${testFile}\nelapsed: ${elapsedMs}ms\nexit: ${result.status}\n\n${result.output}`,
        );
        console.error(`  failure log: ${relative(PROJECT_ROOT, logPath).split(sep).join('/')}`);
        // Keep going so the user sees all failures, not just the first.
      }
    };
    const worker = async () => {
      for (;;) {
        const index = nextFileIndex++;
        const testFile = testFiles[index];
        if (!testFile) return;
        await runOneFile(testFile, index + 1);
      }
    };
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    console.log(
      `Backend files: ${testFiles.length - failedFiles.length} passed, ${failedFiles.length} failed`,
    );
    const slowest = [...durations].sort((a, b) => b.ms - a.ms).slice(0, 5);
    console.log(
      `Slowest files: ${slowest.map((entry) => `${entry.display} (${(entry.ms / 1000).toFixed(1)}s)`).join(', ')}`,
    );
    if (failedFiles.length > 0) {
      console.error(`\nBackend test files failed (${failedFiles.length}):`);
      for (const file of failedFiles) console.error(`  - ${file}`);
    } else {
      console.log(`\nAll ${testFiles.length} backend test files passed.`);
    }
  } finally {
    rmSync(testDbDir, { recursive: true, force: true });
  }

  process.exit(exitCode);
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
