import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

/**
 * Some work belongs to a virtual machine, never to the display its owner is using. A window that
 * announces itself as Koryphaios operations work is that kind of work: it exists so an evaluation can
 * be watched, and the machine to watch it on is the isolated guest, not this one.
 *
 * The rule is a name, deliberately. It is what the window calls itself, so it matches whether the
 * window came from this build, an older one, or a helper someone started by hand. Killing is the
 * remedy because the alternative is a window that keeps taking focus from the person using the Mac.
 */
export const OWNER_DISPLAY_FORBIDDEN = [/kory[\s_.-]*operations/iu] as const;

/** The reason recorded everywhere a process is reported as stopped by this guard. */
export const OWNER_DISPLAY_REASON =
  "Kory operations belongs on the isolated evaluation virtual machine, not the owner's Mac";

export function ownerDisplayRefusal(label: string): string | null {
  return OWNER_DISPLAY_FORBIDDEN.some((pattern) => pattern.test(label))
    ? OWNER_DISPLAY_REASON
    : null;
}

export interface StoppedProcess {
  pid: number;
  command: string;
  reason: string;
}

/** The signal a target is stopped with; injectable so tests never signal real processes. */
export type KillProcess = (pid: number) => void;

const sigkill: KillProcess = (pid) => process.kill(pid, 'SIGKILL');

const PS_LISTING_ARGS = ['-Ao', 'pid=,command='] as const;
const PS_MAX_BUFFER = 4_000_000;

const execFileAsync = promisify(execFile);

/**
 * Pick every process in a `ps -Ao pid=,command=` listing whose command names Kory operations
 * work. This is the pure matching half of the sweep, shared by the synchronous and asynchronous
 * variants so the two paths can never drift on what counts as a match.
 */
export function ownerDisplayTargets(listing: string): StoppedProcess[] {
  const targets: StoppedProcess[] = [];
  for (const line of listing.split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/u.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const command = match[2]!.trim();
    if (!command || pid === process.pid) continue;
    // The guard's own command line contains the pattern it searches for.
    if (command.includes('owner-display-guard')) continue;
    const reason = ownerDisplayRefusal(command);
    if (!reason) continue;
    targets.push({ pid, command: command.slice(0, 240), reason });
  }
  return targets;
}

/** Signal every selected target; a process that already exited is not a failure to stop it. */
function stopTargets(targets: StoppedProcess[], kill: KillProcess): StoppedProcess[] {
  const stopped: StoppedProcess[] = [];
  for (const target of targets) {
    try {
      kill(target.pid);
      stopped.push(target);
    } catch {
      /* a process that already exited is not a failure to stop it */
    }
  }
  return stopped;
}

/**
 * Read the process table synchronously. A single spawn before the server is serving is
 * acceptable; it must never run on a repeating timer, because it blocks the event loop for the
 * whole spawn. Where `ps` does not exist (Windows) the spawn throws and the listing is empty.
 */
function readProcessTableSync(): string {
  try {
    return execFileSync('ps', [...PS_LISTING_ARGS], {
      encoding: 'utf8',
      maxBuffer: PS_MAX_BUFFER,
    });
  } catch {
    return '';
  }
}

/** The same process-table read without blocking the event loop — the form a periodic sweep uses. */
async function readProcessTable(): Promise<string> {
  try {
    const { stdout } = await execFileAsync('ps', [...PS_LISTING_ARGS], {
      encoding: 'utf8',
      maxBuffer: PS_MAX_BUFFER,
    });
    return typeof stdout === 'string' ? stdout : String(stdout);
  } catch {
    return '';
  }
}

export interface OwnerDisplaySyncDeps {
  /** Test seam: replace the process-table read. */
  readListing?: () => string;
  /** Test seam: replace the kill so tests never signal real processes. */
  kill?: KillProcess;
}

export interface OwnerDisplayAsyncDeps {
  /** Test seam: replace the process-table read. */
  readListing?: () => string | Promise<string>;
  /** Test seam: replace the kill so tests never signal real processes. */
  kill?: KillProcess;
}

/**
 * Find and stop every process whose command names Kory operations work. The listing is read from the
 * process table rather than from window server state, so it works whether or not the guard can see
 * windows, and a match is a process that is running on this machine when it should not be.
 *
 * Synchronous on purpose: the only caller is the one-time startup pass, which runs before the
 * server accepts requests. Periodic enforcement must use {@link killOwnerDisplayProcessesAsync}.
 */
export function killOwnerDisplayProcesses(
  now: () => number = Date.now,
  deps: OwnerDisplaySyncDeps = {},
): StoppedProcess[] {
  const stopped = stopTargets(
    ownerDisplayTargets((deps.readListing ?? readProcessTableSync)()),
    deps.kill ?? sigkill,
  );
  if (stopped.length && typeof now === 'function') now();
  return stopped;
}

/**
 * The periodic form of the sweep. Identical matching and killing to
 * {@link killOwnerDisplayProcesses} — both funnel through {@link ownerDisplayTargets} and
 * {@link stopTargets} — but the `ps` spawn is awaited instead of blocking the event loop, so a
 * repeating enforcement pass costs no stalled requests.
 */
export async function killOwnerDisplayProcessesAsync(
  now: () => number = Date.now,
  deps: OwnerDisplayAsyncDeps = {},
): Promise<StoppedProcess[]> {
  const stopped = stopTargets(
    ownerDisplayTargets(await (deps.readListing ?? readProcessTable)()),
    deps.kill ?? sigkill,
  );
  if (stopped.length && typeof now === 'function') now();
  return stopped;
}
