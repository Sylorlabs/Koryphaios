import { spawn, spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { executableSuffixes } from './platform';

export interface RunSyncResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface SpawnOptions {
  cwd?: string;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

export interface SpawnedProcess {
  pid: number | null;
  kill(): void;
  onExit(callback: (code: number | null) => void): void;
  exited: Promise<number | null>;
}

export interface CommandRunner {
  runSync(command: string, args: string[], options?: { timeoutMs?: number }): RunSyncResult;
  spawn(command: string, args: string[], options?: SpawnOptions): SpawnedProcess;
  which(name: string): string | null;
  pathExists(path: string): boolean;
  readText(path: string): string | null;
  removePath(path: string): void;
}

export function createDefaultRunner(): CommandRunner {
  return {
    runSync(command, args, options = {}) {
      try {
        const result = spawnSync(command, args, {
          encoding: 'utf-8',
          timeout: options.timeoutMs ?? 15_000,
          windowsHide: true,
        });
        return {
          status: result.status,
          stdout: typeof result.stdout === 'string' ? result.stdout : '',
          stderr: typeof result.stderr === 'string' ? result.stderr : '',
        };
      } catch (error) {
        return {
          status: null,
          stdout: '',
          stderr: error instanceof Error ? error.message : String(error),
        };
      }
    },
    spawn(command, args, options = {}) {
      let exitResolve: (code: number | null) => void = () => undefined;
      const exited = new Promise<number | null>((resolve) => {
        exitResolve = resolve;
      });
      const exitCallbacks: Array<(code: number | null) => void> = [];
      let settled = false;
      let child: ReturnType<typeof spawn> | null = null;
      try {
        child = spawn(command, args, {
          cwd: options.cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (error) {
        queueMicrotask(() => {
          if (settled) return;
          settled = true;
          exitResolve(null);
          for (const cb of exitCallbacks) cb(null);
        });
        return { pid: null, kill: () => undefined, onExit: (cb) => exitCallbacks.push(cb), exited };
      }
      const finish = (code: number | null): void => {
        if (settled) return;
        settled = true;
        exitResolve(code);
        for (const cb of exitCallbacks) cb(code);
      };
      child.stdout?.on('data', (chunk: Buffer) => options.onStdout?.(chunk.toString('utf-8')));
      child.stderr?.on('data', (chunk: Buffer) => options.onStderr?.(chunk.toString('utf-8')));
      child.once('error', () => finish(null));
      child.once('close', (code) => finish(code));
      let killTimer: ReturnType<typeof setTimeout> | null = null;
      return {
        pid: child.pid ?? null,
        kill() {
          try {
            child?.kill('SIGTERM');
          } catch {
            /* already exited */
          }
          killTimer = setTimeout(() => {
            try {
              child?.kill('SIGKILL');
            } catch {
              /* already exited */
            }
          }, 3000);
          killTimer.unref?.();
        },
        onExit: (cb) => {
          if (settled) cb(null);
          else exitCallbacks.push(cb);
        },
        exited,
      };
    },
    which(name) {
      const path = process.env.PATH;
      if (!path) return null;
      for (const dir of path.split(delimiter)) {
        if (!dir) continue;
        for (const suffix of executableSuffixes()) {
          const full = join(dir, name + suffix);
          try {
            accessSync(full, constants.X_OK);
            return full;
          } catch {
            /* keep looking */
          }
        }
      }
      return null;
    },
    pathExists(path) {
      return existsSync(path);
    },
    readText(path) {
      try {
        return readFileSync(path, 'utf-8');
      } catch {
        return null;
      }
    },
    removePath(path) {
      try {
        rmSync(path, { recursive: true, force: true });
      } catch {
        /* best effort cleanup */
      }
    },
  };
}

export function fileFingerprint(path: string): string | null {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return null;
    return `${path}:${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}
