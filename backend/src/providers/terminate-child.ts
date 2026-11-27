// Shared SIGTERM → grace → SIGKILL termination discipline for CLI provider
// subprocesses (devin / claude / codex inference streams and their probes).
//
// Extracted from the git executor's terminateProcessTree
// (backend/src/kory/git-executor.ts): a CLI child that ignores SIGTERM used to
// be left unreaped, and the consuming async generator — parked on an exit
// event that never arrives — hung the turn forever, defeating every timeout
// in the system (idle timeout, stream timeout, user stop, session erasure).
//
// Process-group coverage: the provider inference spawns pass
// `detached: isUnix()`, which makes the child a POSIX process-group leader, so
// the negative-pid signal reaches the whole group — including grandchildren
// the CLI spawned (MCP servers, tool subprocesses). On Windows there is no
// POSIX group signalling; the direct child kill is the fallback, and the
// SIGKILL escalation also runs taskkill /T /F through the platform helper so
// the tree is still covered. Spawns that are NOT group leaders simply fail the
// negative-pid kill (ESRCH) and fall back to the direct kill — group-kill
// failures never throw.
//
// Every wait is bounded: after the SIGKILL reap window the helper gives up on
// the exit event rather than holding the lane open, unrefs the handle, logs
// the zombie risk, and returns. It never throws and is idempotent — concurrent
// or repeated calls against the same child share one escalation.

import { isWindows, terminateProviderProcessGroup } from '../runtime/platform';
import { providerLog } from '../logger';

/** Time a CLI child gets to honour SIGTERM before SIGKILL. The git executor
 *  uses 250ms for short-lived plumbing commands; these are interactive
 *  inference CLIs with their own shutdown work (flushing transcripts, closing
 *  MCP sessions), so the default is deliberately more generous — while still
 *  bounding every caller-visible wait. */
export const DEFAULT_CLI_TERM_GRACE_MS = 2_000;

/** Bounded wait for the exit event after SIGKILL. A process that survives
 *  SIGKILL is stuck in an uninterruptible state or was never reaped; the lane
 *  must not wait on it past this window. */
export const DEFAULT_CLI_REAP_TIMEOUT_MS = 4_000;

/** The loosest handle shape that covers what the providers actually spawn:
 *  node:child_process ChildProcess (pid/exitCode/'exit'|'close'/'error'
 *  events) and Bun-style subprocess handles (.exited promise). Everything is
 *  optional so unit-test fakes and partial handles typecheck. */
export interface TerminableChildProcess {
  pid?: number | null;
  exitCode?: number | null;
  signalCode?: string | null;
  exited?: Promise<unknown>;
  kill?: (signal?: number | NodeJS.Signals) => unknown;
  once?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  unref?: () => unknown;
}

export interface TerminateChildOptions {
  /** Grace window between SIGTERM and the SIGKILL escalation.
   *  Default {@link DEFAULT_CLI_TERM_GRACE_MS}. */
  graceMs?: number;
  /** Bounded wait for the exit event after SIGKILL before giving up.
   *  Default {@link DEFAULT_CLI_REAP_TIMEOUT_MS}. */
  reapTimeoutMs?: number;
  /** Label used in log lines, typically the provider name. */
  label?: string;
  /** Testing seam for POSIX process-group signalling (defaults to
   *  `process.kill`). Lets tests assert group-kill ordering without stubbing
   *  a global. */
  signalProcessGroup?: (pid: number, signal: number | NodeJS.Signals) => void;
}

const terminationInFlight = new WeakMap<TerminableChildProcess, Promise<void>>();

/**
 * Terminate a CLI child: SIGTERM (plus the POSIX process group), a bounded
 * grace wait, then SIGKILL (group + tree) with a bounded reap wait. The
 * returned promise resolves when the child exits or the reap window elapses —
 * it never rejects. Callers in abort/timeout paths should fire-and-forget it
 * (`void terminateChildProcess(child)`) so termination proceeds in parallel
 * while the consuming generator finishes.
 */
export function terminateChildProcess(
  child: TerminableChildProcess,
  opts: TerminateChildOptions = {},
): Promise<void> {
  const existing = terminationInFlight.get(child);
  if (existing) return existing;
  const task = runTermination(child, opts).finally(() => {
    terminationInFlight.delete(child);
  });
  terminationInFlight.set(child, task);
  return task;
}

async function runTermination(
  child: TerminableChildProcess,
  opts: TerminateChildOptions,
): Promise<void> {
  const graceMs = opts.graceMs ?? DEFAULT_CLI_TERM_GRACE_MS;
  const reapTimeoutMs = opts.reapTimeoutMs ?? DEFAULT_CLI_REAP_TIMEOUT_MS;
  try {
    const isExited = watchExit(child);
    if (isExited()) return;

    signalChild(child, 'SIGTERM', opts);
    if (await waitForExit(isExited, graceMs)) return;

    signalChild(child, 'SIGKILL', opts);
    if (await waitForExit(isExited, reapTimeoutMs)) return;

    // The child never reported an exit even after SIGKILL. Waiting longer
    // would hang the turn; accept the zombie risk, detach our handle, and
    // move on. This is the same trade the git executor makes after both of
    // its bounded waits are exhausted.
    providerLog.warn(
      { provider: opts.label, pid: child.pid ?? undefined },
      'CLI child never reported an exit after SIGKILL — leaving an unreaped process behind',
    );
    try {
      child.unref?.();
    } catch {
      /* unref unsupported or the handle is already gone */
    }
  } catch (err: unknown) {
    // Termination runs inside abort/timeout paths; it must never throw into
    // them. The child stays whatever state it is in — the caller has already
    // moved on.
    providerLog.debug(
      { err: err instanceof Error ? err.message : String(err), provider: opts.label },
      'terminateChildProcess swallowed an unexpected error',
    );
  }
}

/** Signal the process group where it exists, then the direct child. Every
 *  arm is independently guarded: a group that vanished mid-shutdown or a
 *  handle that reports an already-dead child must not abort the sequence. */
function signalChild(
  child: TerminableChildProcess,
  signal: NodeJS.Signals,
  opts: TerminateChildOptions,
): void {
  const pid =
    typeof child.pid === 'number' && Number.isInteger(child.pid) && child.pid > 0
      ? child.pid
      : 0;
  if (!isWindows() && pid > 0) {
    try {
      // Negative pid targets the POSIX process group. `detached: isUnix()`
      // at spawn makes the child its group leader, so this reaches the CLI's
      // grandchildren as well. ESRCH (group gone) or EPERM fall through to
      // the direct kill below — group kill is best-effort, never mandatory.
      (opts.signalProcessGroup ?? process.kill.bind(process))(-pid, signal);
    } catch {
      /* group gone or not signallable — the direct kill below still applies */
    }
  }
  if (isWindows() && signal === 'SIGKILL' && pid > 0) {
    // Windows has no negative-pid group kill; taskkill /T /F is the tree
    // kill. Only needed at escalation — the SIGTERM stage's direct kill is
    // already a TerminateProcess on that OS.
    terminateProviderProcessGroup(pid);
  }
  try {
    child.kill?.(signal);
  } catch {
    /* the process may already have exited */
  }
}

/** Compose every exit signal the handle shape offers: the .exited promise
 *  (Bun handles and test fakes), the 'exit'/'close'/'error' events (Node
 *  ChildProcess), and a synchronous exitCode/signalCode poll as the last
 *  resort. Returns a predicate; never throws. */
function watchExit(child: TerminableChildProcess): () => boolean {
  let settled = false;
  const mark = () => {
    settled = true;
  };
  try {
    const exited = child.exited;
    if (exited && typeof exited.then === 'function') {
      void exited.then(mark, mark);
    }
  } catch {
    /* non-standard handle — the event and poll fallbacks still apply */
  }
  if (typeof child.once === 'function') {
    for (const event of ['exit', 'close', 'error'] as const) {
      try {
        child.once(event, mark);
      } catch {
        /* keep the poll fallback */
      }
    }
  }
  return () =>
    settled ||
    (child.exitCode !== null && child.exitCode !== undefined) ||
    (child.signalCode !== null && child.signalCode !== undefined);
}

async function waitForExit(isExited: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!isExited()) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await sleep(Math.min(10, remaining));
  }
  return true;
}

/** Unref'd sleep: a fire-and-forget termination must not hold the backend
 *  process open at shutdown while it waits out its grace window. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    (timer as unknown as { unref?: () => void }).unref?.();
  });
}
