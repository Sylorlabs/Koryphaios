// Self-watchdog child — the wedged-backend escape hatch.
//
// This process is deliberately dependency-free (node builtins, plus the two
// builtin-only runtime modules it imports) so it can
// run in every layout: compiled standalone binary, bundled build, or source
// tree. Its one job is to detect a backend that is ALIVE BUT WEDGED — the
// event-loop-blocked failure mode that no in-process watchdog can escape,
// because a permanently blocked loop never runs JavaScript again — and kill
// it so the OS supervisor (launchd KeepAlive / systemd Restart / the shell's
// dev supervisor) resurrects a clean backend.
//
// Fail-closed contract: if /api/health cannot prove the parent pid is serving
// for a sustained unbroken window, the backend is useless to every client
// regardless of cause. Termination is the correct outcome — the frontend
// covers the few seconds of supervised restart with the backend-down overlay.
//
// False-positive analysis:
//   - Machine sleep: the watchdog sleeps too; probes resume after wake and a
//     healthy backend resets the counter on the first success.
//   - Startup/migrations: no counting before the first matched healthy probe,
//     plus a generous grace window from spawn.
//   - Legitimate load: health is a tiny JSON read; a loop too starved to
//     answer it for a full minute cannot serve users either.
//
// Usage: self-watchdog-child <parentPid> <host> <port>

import { captureWedgeEvidence } from './wedge-evidence';

const PROBE_INTERVAL_MS = Number(process.env.KORY_WATCHDOG_PROBE_MS ?? 5_000);
const PROBE_TIMEOUT_MS = Number(process.env.KORY_WATCHDOG_PROBE_TIMEOUT_MS ?? 4_000);
const MAX_CONSECUTIVE_FAILURES = Number(process.env.KORY_WATCHDOG_MAX_FAILURES ?? 12);
const STARTUP_GRACE_MS = Number(process.env.KORY_WATCHDOG_GRACE_MS ?? 150_000);
const TERM_GRACE_MS = Number(process.env.KORY_WATCHDOG_TERM_GRACE_MS ?? 10_000);
/** Record evidence halfway to the kill, while the stall is certainly ongoing. */
const EVIDENCE_AT_FAILURES = Math.max(1, Math.ceil(MAX_CONSECUTIVE_FAILURES / 2));
const EVIDENCE_WAIT_MS = 20_000;

export interface WatchdogVerdictInput {
  probeOk: boolean;
  pidMatches: boolean;
  consecutiveFailures: number;
  armed: boolean;
  elapsedSinceSpawnMs: number;
}

/**
 * Pure decision logic, exported for tests. A probe only counts as a failure
 * once the watchdog is armed (the backend has proven it can serve health at
 * least once) or the startup grace window has elapsed — otherwise a slow
 * first boot would be indistinguishable from a wedge.
 */
export function evaluateProbe(input: WatchdogVerdictInput): {
  success: boolean;
  countsAsFailure: boolean;
  shouldTerminate: boolean;
} {
  const success = input.probeOk && input.pidMatches;
  if (success) return { success: true, countsAsFailure: false, shouldTerminate: false };
  const counting = input.armed || input.elapsedSinceSpawnMs >= STARTUP_GRACE_MS;
  if (!counting) return { success: false, countsAsFailure: false, shouldTerminate: false };
  const failures = input.consecutiveFailures + 1;
  return {
    success: false,
    countsAsFailure: true,
    shouldTerminate: failures >= MAX_CONSECUTIVE_FAILURES,
  };
}

function parentAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function probeHealth(
  host: string,
  port: number,
  parentPid: number,
): Promise<{ probeOk: boolean; pidMatches: boolean }> {
  try {
    const response = await fetch(`http://${host}:${port}/api/health`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!response.ok) return { probeOk: false, pidMatches: false };
    const body = (await response.json()) as { data?: { pid?: number } };
    return { probeOk: true, pidMatches: body?.data?.pid === parentPid };
  } catch {
    return { probeOk: false, pidMatches: false };
  }
}

function log(message: string, extra?: Record<string, unknown>): void {
  try {
    process.stderr.write(`${JSON.stringify({ watchdog: true, message, ...extra })}\n`);
  } catch {
    // The watchdog never fails noisily.
  }
}

async function terminateParent(pid: number): Promise<void> {
  log('terminating wedged backend', { parentPid: pid });
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
  const deadline = Date.now() + TERM_GRACE_MS;
  while (Date.now() < deadline) {
    if (!parentAlive(pid)) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  log('backend survived SIGTERM — escalating to SIGKILL', { parentPid: pid });
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

export async function runSelfWatchdogChild(): Promise<void> {
  const parentPid = Number(process.argv[2]);
  const host = process.argv[3] || '127.0.0.1';
  const port = Number(process.argv[4]);
  if (!Number.isInteger(parentPid) || parentPid <= 1 || !Number.isInteger(port) || port <= 0) {
    log('invalid watchdog arguments — exiting', { argv: process.argv.slice(2) });
    process.exit(2);
  }

  const spawnedAt = Date.now();
  let consecutiveFailures = 0;
  let armed = false;
  let evidence: Promise<void> = Promise.resolve();
  log('watchdog started', { parentPid, host, port });

  for (;;) {
    await new Promise((r) => setTimeout(r, PROBE_INTERVAL_MS));
    try {
      if (!parentAlive(parentPid)) {
        log('parent backend is gone — watchdog exiting', { parentPid });
        process.exit(0);
      }
      const probe = await probeHealth(host, port, parentPid);
      const verdict = evaluateProbe({
        probeOk: probe.probeOk,
        pidMatches: probe.pidMatches,
        consecutiveFailures,
        armed,
        elapsedSinceSpawnMs: Date.now() - spawnedAt,
      });
      if (verdict.success) {
        if (!armed) log('backend first healthy probe — watchdog armed', { parentPid });
        armed = true;
        consecutiveFailures = 0;
        continue;
      }
      if (!verdict.countsAsFailure) continue;
      consecutiveFailures++;
      log('health probe failed', { parentPid, consecutiveFailures, armed });
      if (consecutiveFailures === EVIDENCE_AT_FAILURES) {
        // Not awaited here: probing, and recovery, must carry on meanwhile.
        evidence = captureWedgeEvidence(parentPid).then((path) => {
          if (path) log('stall evidence written', { parentPid, path });
        });
      }
      if (verdict.shouldTerminate) {
        await Promise.race([evidence, new Promise((r) => setTimeout(r, EVIDENCE_WAIT_MS))]);
        await terminateParent(parentPid);
        process.exit(0);
      }
    } catch (error) {
      // A watchdog bug must never kill the backend — log and keep probing.
      log('watchdog loop error — continuing', {
        err: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

// Only run when executed directly, not when imported by tests.
if (import.meta.main) {
  void runSelfWatchdogChild();
}
