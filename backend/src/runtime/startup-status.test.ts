import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import {
  createIsolatedBackendFileContext,
  createIsolatedTestEnvironment,
} from '../../../scripts/test-backend-isolated';
import {
  clearStartupStatus,
  markStartupReady,
  reportStartupPhase,
  setStartupStatusPathForTesting,
  type StartupStatus,
} from './startup-status';

let scratchDir = '';

afterEach(() => {
  setStartupStatusPathForTesting(null);
  if (scratchDir) {
    rmSync(scratchDir, { recursive: true, force: true });
    scratchDir = '';
  }
});

function useScratchPath(): string {
  scratchDir = mkdtempSync(join(tmpdir(), 'kory-startup-status-'));
  const path = join(scratchDir, '.koryphaios', '.startup-status.json');
  setStartupStatusPathForTesting(path);
  return path;
}

function readStatus(path: string): StartupStatus {
  return JSON.parse(readFileSync(path, 'utf-8')) as StartupStatus;
}

describe('startup status marker', () => {
  test('reportStartupPhase writes this process pid, phase, and detail', () => {
    const path = useScratchPath();
    reportStartupPhase('database-migrations', 'Applying migration 0059: notes');
    const status = readStatus(path);
    expect(status.pid).toBe(process.pid);
    expect(status.phase).toBe('database-migrations');
    expect(status.detail).toBe('Applying migration 0059: notes');
    expect(status.ready).toBe(false);
    expect(status.startedAt).toBeGreaterThan(0);
    expect(status.phaseStartedAt).toBeGreaterThanOrEqual(status.startedAt);
    expect(status.updatedAt).toBeGreaterThanOrEqual(status.phaseStartedAt);
  });

  test('a later phase keeps the original startedAt', () => {
    const path = useScratchPath();
    reportStartupPhase('configuration');
    const first = readStatus(path);
    reportStartupPhase('encryption');
    const second = readStatus(path);
    expect(second.startedAt).toBe(first.startedAt);
    expect(second.phase).toBe('encryption');
    expect(second.detail).toBeNull();
    expect(second.phaseStartedAt).toBeGreaterThanOrEqual(first.phaseStartedAt);
  });

  test('markStartupReady flips phase to ready', () => {
    const path = useScratchPath();
    reportStartupPhase('background-services');
    markStartupReady();
    const status = readStatus(path);
    expect(status.phase).toBe('ready');
    expect(status.ready).toBe(true);
    expect(status.pid).toBe(process.pid);
  });

  test('clearStartupStatus removes the file this process wrote', () => {
    const path = useScratchPath();
    reportStartupPhase('configuration');
    expect(existsSync(path)).toBe(true);
    clearStartupStatus();
    expect(existsSync(path)).toBe(false);
  });

  test('clearStartupStatus never removes a marker owned by another pid', () => {
    const path = useScratchPath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify({
        pid: process.pid + 1,
        phase: 'ready',
        detail: null,
        startedAt: 1,
        phaseStartedAt: 1,
        updatedAt: 1,
        ready: true,
      }),
    );
    clearStartupStatus();
    expect(existsSync(path)).toBe(true);
  });
});

test(
  'parallel backend files retain independent startup markers and disposable state',
  async () => {
    scratchDir = mkdtempSync(join(tmpdir(), 'kory-startup-file-isolation-'));
    const baseEnv = createIsolatedTestEnvironment(
      {
        PATH: process.env.PATH,
        PATHEXT: process.env.PATHEXT,
        SystemRoot: process.env.SystemRoot,
        SYSTEMROOT: process.env.SYSTEMROOT,
        WINDIR: process.env.WINDIR,
        COMSPEC: process.env.COMSPEC,
        OPENAI_API_KEY: 'must-not-cross',
      },
      join(scratchDir, 'home'),
    );
    const first = createIsolatedBackendFileContext(scratchDir, 1, baseEnv);
    const second = createIsolatedBackendFileContext(scratchDir, 2, baseEnv);

    for (const key of [
      'HOME',
      'USERPROFILE',
      'TMPDIR',
      'TEMP',
      'TMP',
      'XDG_CONFIG_HOME',
      'XDG_DATA_HOME',
      'XDG_CACHE_HOME',
      'APPDATA',
      'LOCALAPPDATA',
      'KORYPHAIOS_DATA_DIR',
      'KORYPHAIOS_SKILLS_HOME',
      'KORYPHAIOS_WORKFLOWS_HOME',
      'PROJECT_ROOT',
      'LOG_DIR',
    ]) {
      expect(first.env[key]).toBeDefined();
      expect(second.env[key]).toBeDefined();
      expect(first.env[key]).not.toBe(second.env[key]);
    }
    expect(first.env.HOME).toBe(join(scratchDir, 'home', '1'));
    expect(second.env.HOME).toBe(join(scratchDir, 'home', '2'));
    expect(baseEnv.HOME).toBe(join(scratchDir, 'home'));
    expect(existsSync(first.env.TMPDIR!)).toBe(true);
    expect(existsSync(second.env.TMPDIR!)).toBe(true);
    expect(existsSync(first.env.PROJECT_ROOT!)).toBe(true);
    expect(existsSync(second.env.PROJECT_ROOT!)).toBe(true);
    expect(first.databaseUrl).toBe(`sqlite:${join(scratchDir, 'db', '1.db')}`);
    expect(second.databaseUrl).toBe(`sqlite:${join(scratchDir, 'db', '2.db')}`);
    expect(first.env.OPENAI_API_KEY).toBeUndefined();
    expect(second.env.OPENAI_API_KEY).toBeUndefined();
    expect(first.env.KORY_RUN_LIVE_PROVIDER_TESTS).toBe('0');
    expect(second.env.KORY_RUN_LIVE_PROVIDER_TESTS).toBe('0');

    // Test two real startup-module processes concurrently. Even when both write
    // the same marker basename, each must retain its own process and phase.
    const launch = (
      context: ReturnType<typeof createIsolatedBackendFileContext>,
      phase: string,
    ) =>
      new Promise<{ pid: number; code: number | null; signal: string | null }>((resolve) => {
        const child = spawn(
          process.execPath,
          [
            '--no-env-file',
            '-e',
            `import { reportStartupPhase } from "./backend/src/runtime/startup-status"; reportStartupPhase(${JSON.stringify(phase)});`,
          ],
          {
            cwd: join(import.meta.dir, '..', '..', '..'),
            env: { ...context.env, DATABASE_URL: context.databaseUrl },
            stdio: 'ignore',
          },
        );
        const timeout = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            /* already exited */
          }
        }, 10_000);
        child.once('error', () => {
          clearTimeout(timeout);
          resolve({ pid: child.pid ?? -1, code: null, signal: null });
        });
        child.once('close', (code, signal) => {
          clearTimeout(timeout);
          resolve({ pid: child.pid ?? -1, code, signal });
        });
      });
    const [one, two] = await Promise.all([launch(first, 'file-one'), launch(second, 'file-two')]);
    expect(one.code).toBe(0);
    expect(two.code).toBe(0);
    expect(one.pid).toBeGreaterThan(0);
    expect(two.pid).toBeGreaterThan(0);
    const onePath = join(first.env.KORYPHAIOS_DATA_DIR!, '.koryphaios', '.startup-status.json');
    const twoPath = join(second.env.KORYPHAIOS_DATA_DIR!, '.koryphaios', '.startup-status.json');
    expect(onePath).not.toBe(twoPath);
    expect(readStatus(onePath)).toMatchObject({ pid: one.pid, phase: 'file-one', ready: false });
    expect(readStatus(twoPath)).toMatchObject({ pid: two.pid, phase: 'file-two', ready: false });
    expect(existsSync(`${onePath}.tmp`)).toBe(false);
    expect(existsSync(`${twoPath}.tmp`)).toBe(false);
  },
  20_000,
);

test('per-file context leaves explicit live-provider environment unchanged', () => {
  scratchDir = mkdtempSync(join(tmpdir(), 'kory-live-file-context-'));
  const baseEnv = { KORY_RUN_LIVE_PROVIDER_TESTS: '1', HOME: 'explicit-live-home' };
  const file = createIsolatedBackendFileContext(scratchDir, 1, baseEnv);
  expect(file.env).toEqual(baseEnv);
  expect(file.env).not.toBe(baseEnv);
  expect(file.databaseUrl).toBe(`sqlite:${join(scratchDir, 'db', '1.db')}`);
});

describe('startup launch marker', () => {
  test('server.ts evaluates the launch marker before every other import', () => {
    const source = readFileSync(join(import.meta.dir, '..', 'server.ts'), 'utf8');
    const firstImport = source
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.startsWith('import'));
    expect(firstImport).toBe("import './runtime/startup-launch-marker';");
  });
});
