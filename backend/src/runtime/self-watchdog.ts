// Parent side of the wedged-backend self-watchdog.
//
// Spawns the tiny dependency-free watchdog child that probes /api/health and
// kills this process if the event loop is too starved to answer for a
// sustained window — the one failure mode nothing inside the process can
// escape, because a permanently blocked loop never runs JavaScript again.
// The OS supervisor (launchd KeepAlive / systemd Restart / dev supervisor)
// then resurrects a clean backend while the frontend covers the gap.
//
// The watchdog is started only after the port is bound: before that, startup
// progress is owned by the shell's .startup-status.json readiness wait.
//
// The parent also supervises the watchdog itself: a static lane re-checks the
// child on a slow cadence and respawns it with the original arguments if it
// died, so a crashed watchdog cannot silently strip the backend of its only
// wedged-loop protection.

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { serverLog } from '../logger';
import { laneInterval, type LaneTimer } from './lanes';
import { BACKEND_ROOT } from './paths';
import { isCompiledStandalone } from './standalone';

export const KORY_BACKEND_WATCHDOG_ARG = '--kory-backend-watchdog';

/** Static lane name for the watchdog supervision duty — never pid-scoped. */
const SUPERVISOR_LANE = 'self-watchdog.supervise';

/** Read at call time so tests can tune the cadence. */
function supervisorIntervalMs(): number {
  return Number(process.env.KORY_WATCHDOG_SUPERVISE_MS ?? 30_000);
}

let watchdogChild: ChildProcess | null = null;
let watchdogArgs: { host: string; port: number } | null = null;
let supervisorTimer: LaneTimer | null = null;
let missingEntrypointWarned = false;
let spawnImpl: typeof spawn = spawn;

/**
 * Normalize a bind host into a connectable URL authority for health probes.
 * `0.0.0.0` and `::` are unspecified addresses — bindable, not connectable —
 * so they map to the matching loopback. IPv6 literals must be bracket-wrapped:
 * `http://::1:3001/api/health` fails to parse, which used to make every probe
 * throw until the watchdog killed a perfectly healthy IPv6 backend.
 */
export function probeHostFor(host: string): string {
  const trimmed = host.trim();
  if (trimmed === '0.0.0.0') return '127.0.0.1';
  if (trimmed === '::' || trimmed === '[::]') return '[::1]';
  if (trimmed.includes(':')) {
    return trimmed.startsWith('[') ? trimmed : `[${trimmed}]`;
  }
  return trimmed;
}

/**
 * Is this child handle still backed by a live process? The 'exit' handler is
 * the primary signal, but a handle whose event was missed (or whose process
 * was reaped out from under it) is caught here too. Exported for tests.
 */
export function watchdogChildAlive(child: ChildProcess | null): boolean {
  if (!child) return false;
  if (child.exitCode !== null || child.killed) return false;
  if (typeof child.pid !== 'number') return false;
  try {
    process.kill(child.pid, 0);
    return true;
  } catch {
    return false;
  }
}

function watchdogCommand(): { command: string; args: string[] } | null {
  if (isCompiledStandalone()) {
    return { command: process.execPath, args: [KORY_BACKEND_WATCHDOG_ARG] };
  }
  const candidates = [
    join(import.meta.dir, 'self-watchdog-child.ts'),
    join(import.meta.dir, 'self-watchdog-child.js'),
    join(BACKEND_ROOT, 'src', 'runtime', 'self-watchdog-child.ts'),
    join(BACKEND_ROOT, 'build', 'self-watchdog-child.js'),
  ];
  const script = candidates.find((candidate) => existsSync(candidate));
  if (!script) return null;
  return { command: process.execPath, args: [script] };
}

/**
 * Spawn one watchdog child generation. Returns the handle, or null when the
 * entrypoint is missing or spawn threw. The 'exit'/'error' handlers only
 * clear the module handle when it still points at THIS generation, so a late
 * event from a dead child never wipes a newer respawn.
 */
function spawnWatchdogChild(host: string, port: number): ChildProcess | null {
  const spec = watchdogCommand();
  if (!spec) {
    if (!missingEntrypointWarned) {
      missingEntrypointWarned = true;
      serverLog.warn(
        'Self-watchdog entrypoint not found — wedged-backend detection unavailable (will retry)',
      );
    }
    return null;
  }
  missingEntrypointWarned = false;
  const probeHost = probeHostFor(host);
  try {
    const child = spawnImpl(
      spec.command,
      [...spec.args, String(process.pid), probeHost, String(port)],
      {
        cwd: BACKEND_ROOT,
        env: process.env,
        stdio: ['ignore', 'ignore', 'inherit'],
        detached: false,
      },
    );
    child.on('error', (error) => {
      serverLog.warn(
        { err: error instanceof Error ? error.message : String(error) },
        'Self-watchdog child failed to spawn — wedged-backend detection unavailable',
      );
      if (watchdogChild === child) watchdogChild = null;
    });
    child.on('exit', (code) => {
      if (code !== 0 && code !== null) {
        serverLog.warn({ code }, 'Self-watchdog child exited unexpectedly');
      }
      if (watchdogChild === child) watchdogChild = null;
    });
    serverLog.info({ host: probeHost, port, pid: process.pid }, 'Self-watchdog started');
    return child;
  } catch (error) {
    serverLog.warn(
      { err: error instanceof Error ? error.message : String(error) },
      'Self-watchdog spawn threw — wedged-backend detection unavailable',
    );
    return null;
  }
}

/**
 * One supervisor pass: if the watchdog was configured and its child is gone,
 * respawn it with the original arguments. The spawn lookup is retried each
 * pass, so an entrypoint that appears later (a build landing after startup)
 * is picked up — bounded by the lane cadence so it never respawn-spams.
 * Exported for tests; in production it runs only inside the supervisor lane.
 */
export function superviseWatchdogTick(): void {
  if (!watchdogArgs) return;
  if (watchdogChildAlive(watchdogChild)) return;
  watchdogChild = null;
  watchdogChild = spawnWatchdogChild(watchdogArgs.host, watchdogArgs.port);
}

function ensureSupervisor(): void {
  if (supervisorTimer) return;
  // laneInterval unrefs its timer by default — supervision never keeps the
  // process alive. The static name means repeated calls can never stack a
  // second duty; the timer guard makes that concrete.
  supervisorTimer = laneInterval(SUPERVISOR_LANE, supervisorIntervalMs(), () => {
    superviseWatchdogTick();
  });
}

/**
 * Spawn the watchdog child for this backend process and keep it supervised.
 * Idempotent: a live child is never duplicated, and repeated calls only
 * refresh the respawn arguments. The child exits on its own once this process
 * is gone, so no shutdown wiring is required; a backend that never answers
 * health is terminated by the child.
 */
export function startSelfWatchdog(host: string, port: number): void {
  if (process.env.KORY_WATCHDOG_DISABLED === '1') return;
  watchdogArgs = { host, port };
  ensureSupervisor();
  if (watchdogChildAlive(watchdogChild)) return;
  watchdogChild = null;
  watchdogChild = spawnWatchdogChild(host, port);
}

/** Test seam: read the module's current watchdog state. */
export function getWatchdogStateForTesting(): {
  child: ChildProcess | null;
  args: { host: string; port: number } | null;
  supervising: boolean;
} {
  return { child: watchdogChild, args: watchdogArgs, supervising: supervisorTimer !== null };
}

/** Test seam: install a fake child handle (null clears it). */
export function setWatchdogChildForTesting(child: ChildProcess | null): void {
  watchdogChild = child;
}

/** Test seam: replace the spawn used for the watchdog child (null restores). */
export function setWatchdogSpawnForTesting(impl: typeof spawn | null): void {
  spawnImpl = impl ?? spawn;
}

/** Test seam: stop the supervisor lane and reset all module state. */
export function resetSelfWatchdogForTesting(): void {
  supervisorTimer?.stop();
  supervisorTimer = null;
  watchdogChild = null;
  watchdogArgs = null;
  missingEntrypointWarned = false;
  spawnImpl = spawn;
}
