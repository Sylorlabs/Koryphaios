// One PTY-backed shell. Owns the Bun.Terminal, the scrollback ring buffer and
// the per-terminal output sequence. It knows nothing about routing or
// permissions: the service decides who may reach it, and `publish` is the only
// way output leaves.

import { homedir, userInfo } from 'node:os';
import type { TerminalInfo, TerminalScope, TerminalScrollback } from '@koryphaios/shared';
import type { WSMessage } from '@koryphaios/shared';
import {
  TERMINAL_MAX_COLS,
  TERMINAL_MAX_ROWS,
  TERMINAL_MIN_COLS,
  TERMINAL_MIN_ROWS,
  TERMINAL_SCROLLBACK_BYTES,
} from '@koryphaios/shared';
import { terminalLog } from '../logger';
import { laneWrap } from '../runtime/lanes';
import { isWindows } from '../runtime/platform';

/** Micro-batch window for PTY output (~one frame at 60fps). Interactive echo
 *  stays immediate to the eye while bulk output collapses into one frame per
 *  window instead of one message per read. */
export const TERMINAL_OUTPUT_FLUSH_MS = 16;
/** Give the owned interactive shell time to run its normal HUP/job cleanup
 * before forcing only its existing subprocess handle. No PID/group discovery. */
export const MANUAL_TERMINAL_HANGUP_GRACE_MS = 500;

/** Byte-capped FIFO of PTY output chunks. Evicts whole chunks from the front. */
export class ScrollbackRing {
  private chunks: Array<{ seq: number; bytes: Uint8Array }> = [];
  private size = 0;
  private evicted = false;

  constructor(private readonly capacity: number = TERMINAL_SCROLLBACK_BYTES) {}

  append(seq: number, bytes: Uint8Array): void {
    const kept =
      bytes.byteLength > this.capacity ? bytes.subarray(bytes.byteLength - this.capacity) : bytes;
    this.chunks.push({ seq, bytes: kept });
    this.size += kept.byteLength;
    while (this.size > this.capacity && this.chunks.length > 1) {
      const dropped = this.chunks.shift()!;
      this.size -= dropped.bytes.byteLength;
      this.evicted = true;
    }
  }

  /** Concatenated retained bytes plus the sequence range they cover. */
  snapshot(lastSeq: number): {
    bytes: Uint8Array;
    fromSeq: number;
    throughSeq: number;
    truncated: boolean;
  } {
    const out = new Uint8Array(this.size);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk.bytes, offset);
      offset += chunk.bytes.byteLength;
    }
    const first = this.chunks[0];
    return {
      bytes: out,
      fromSeq: first ? first.seq : lastSeq + 1,
      throughSeq: lastSeq,
      truncated: this.evicted,
    };
  }
}

export interface TerminalSessionOptions {
  id: string;
  sessionId: string;
  scope: TerminalScope;
  preset?: TerminalInfo['preset'];
  environmentShell?: string;
  name: string;
  cwd: string;
  command: string;
  args: string[];
  cols: number;
  rows: number;
  env?: Record<string, string | undefined>;
  /** Explicit user-native terminal must not inherit backend/provider secrets. */
  nativeUserEnvironment?: boolean;
  /** Live delivery to the owning chat. Called in output order. */
  publish: (message: WSMessage) => void;
  now?: () => number;
}

export function clampCols(value: number): number {
  return Math.min(Math.max(Math.floor(value), TERMINAL_MIN_COLS), TERMINAL_MAX_COLS);
}

export function clampRows(value: number): number {
  return Math.min(Math.max(Math.floor(value), TERMINAL_MIN_ROWS), TERMINAL_MAX_ROWS);
}

/** The environment a user shell starts with: the backend's own environment
 *  plus terminal capability hints and accurate cwd/account defaults when
 *  spawned from a login service (launchd/systemd) that omits them. */
export function terminalEnvironment(
  extra?: Record<string, string | undefined>,
  options?: { cwd?: string; shell?: string; nativeUserEnvironment?: boolean },
): Record<string, string> {
  const env: Record<string, string> = {};
  // The explicit Freebuff terminal is a user shell, not a managed provider
  // child. A backend can carry API keys, KMS secrets and grants; none belong
  // in this terminal merely because the user clicked an affordance.
  const base = options?.nativeUserEnvironment
    ? Object.fromEntries(
        Object.entries(process.env).filter(([key]) =>
          /^(?:PATH|HOME|USERPROFILE|USER|USERNAME|LOGNAME|SHELL|LANG|LANGUAGE|LC_[A-Z_]+|TMPDIR|TMP|TEMP|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PATHEXT|APPDATA|LOCALAPPDATA|HOMEDRIVE|HOMEPATH)$/i.test(
            key,
          ),
        ),
      )
    : { ...process.env, ...extra };
  for (const [key, value] of Object.entries(base)) {
    if (typeof value === 'string') env[key] = value;
  }
  if (options?.cwd) {
    env.PWD = options.cwd;
    delete env.OLDPWD;
  }
  if (options?.shell && !env.SHELL) {
    env.SHELL = options.shell;
  }
  if (!env.HOME) {
    try {
      env.HOME = homedir();
    } catch {
      /* keep unset */
    }
  }
  if (!env.USER || !env.LOGNAME) {
    try {
      const username = userInfo().username;
      if (username) {
        env.USER ||= username;
        env.LOGNAME ||= username;
      }
    } catch {
      /* keep unset */
    }
  }
  if (!env.LANG && !env.LC_ALL && !env.LC_CTYPE) {
    env.LANG = 'en_US.UTF-8';
  }
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  env.TERM_PROGRAM = 'Koryphaios';
  return env;
}

export class TerminalSession {
  readonly id: string;
  readonly sessionId: string;
  readonly scope: TerminalScope;
  readonly preset?: TerminalInfo['preset'];
  readonly name: string;
  readonly cwd: string;
  readonly shell: string;
  readonly createdAt: number;

  private cols: number;
  private rows: number;
  private status: 'running' | 'exited' = 'running';
  private exitCode: number | null = null;
  private signal: string | null = null;
  private exitedAt: number | null = null;
  private seq = 0;
  private readonly ring = new ScrollbackRing();
  private readonly publish: (message: WSMessage) => void;
  private readonly now: () => number;
  private readonly gracefulManualHangup: boolean;
  private disposed = false;
  private manualHangupRequested = false;
  private manualHangupTimer: ReturnType<typeof setTimeout> | null = null;
  private procSettled = false;
  private pendingManualTerminal: TerminalSession['terminal'] = null;
  // Output batching. A noisy build produces hundreds of PTY chunks a second;
  // publishing each as its own base64 frame put the whole broker → broadcast →
  // xterm pipeline on the hot path per chunk. Chunks merge over a frame-scale
  // window into one ring entry and one published message. The sequence numbers
  // flushes, not raw chunks, so it stays dense — the client resyncs on gaps,
  // and a gap that is really a merge must never be fabricated.
  private pendingOutput: Uint8Array[] = [];
  private pendingOutputBytes = 0;
  private outputFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private terminal: {
    write(data: string | Uint8Array): number;
    resize(cols: number, rows: number): void;
    close(): void;
  } | null = null;
  private proc: {
    kill(signal?: number | NodeJS.Signals): void;
    exited: Promise<number>;
    signalCode?: string | null;
  } | null = null;

  constructor(options: TerminalSessionOptions) {
    this.id = options.id;
    this.sessionId = options.sessionId;
    this.scope = options.scope;
    this.preset = options.preset;
    this.name = options.name;
    this.cwd = options.cwd;
    this.shell = [options.command, ...options.args].join(' ');
    this.cols = clampCols(options.cols);
    this.rows = clampRows(options.rows);
    this.publish = options.publish;
    this.now = options.now ?? Date.now;
    this.createdAt = this.now();
    // Only explicit native manual terminals take this POSIX lifecycle path.
    // Ordinary shells and Windows ConPTY keep their existing behavior.
    this.gracefulManualHangup = options.nativeUserEnvironment === true && !isWindows();

    // Bun.Terminal gives the child a real PTY (ConPTY on Windows). `data`
    // receives raw bytes; they are never decoded here, so UTF-8 sequences
    // split across reads reach the client intact.
    const proc = Bun.spawn([options.command, ...options.args], {
      cwd: options.cwd,
      env: terminalEnvironment(options.env, {
        cwd: options.cwd,
        shell: options.environmentShell ?? options.command,
        nativeUserEnvironment: options.nativeUserEnvironment,
      }),
      terminal: {
        cols: this.cols,
        rows: this.rows,
        data: (_term: unknown, bytes: Uint8Array) => this.onData(bytes),
      },
    } as unknown as Parameters<typeof Bun.spawn>[1]) as unknown as {
      terminal: TerminalSession['terminal'];
      kill(signal?: number | NodeJS.Signals): void;
      exited: Promise<number>;
      signalCode?: string | null;
    };
    this.proc = proc;
    this.terminal = proc.terminal;
    proc.exited.then(
      (code) => {
        this.procSettled = true;
        this.clearManualHangupTimer();
        this.closePendingManualTerminal();
        this.onExit(code, proc.signalCode ?? null);
      },
      (error) => {
        this.procSettled = true;
        this.clearManualHangupTimer();
        this.closePendingManualTerminal();
        terminalLog.warn({ terminalId: this.id, error: String(error) }, 'Terminal process failed');
        this.onExit(null, null);
      },
    );
    terminalLog.info(
      { terminalId: this.id, sessionId: this.sessionId, scope: this.scope },
      'Terminal started',
    );
  }

  get isRunning(): boolean {
    return this.status === 'running';
  }

  get lastSeq(): number {
    return this.seq;
  }

  // Bun's PTY subsystem invokes this synchronously on its own internals —
  // nothing in this path may throw. The lane wrap (created once, a registry
  // lookup per chunk) contains any fault in the copy, ring append, or publish
  // so it can never escape into Bun. Inside the lane, the ring append runs
  // before publish: if live delivery faults, scrollback still has the bytes.
  private readonly onData = laneWrap('terminal.pty-data', (bytes: Uint8Array): void => {
    if (this.status !== 'running' || this.disposed) return;
    // Copy: the runtime may reuse the buffer after the callback returns.
    this.pendingOutput.push(new Uint8Array(bytes));
    this.pendingOutputBytes += bytes.byteLength;
    if (this.outputFlushTimer !== null) return;
    // The timer opens once per batch and is never reset by later chunks: a
    // steady stream flushes every window instead of being debounced into one
    // big blob. Clearing the handle ahead of the lane-wrapped flush keeps a
    // dropped flush (lane cooldown) from wedging the batcher — the next chunk
    // simply opens a new window and the buffered bytes ride along.
    this.outputFlushTimer = setTimeout(() => {
      this.outputFlushTimer = null;
      this.flushPendingOutput();
    }, TERMINAL_OUTPUT_FLUSH_MS);
  });

  private readonly flushPendingOutput = laneWrap('terminal.pty-flush', (): void => {
    this.drainPendingOutput();
  });

  /** Concatenate the open batch into one buffer, clearing the accumulator. */
  private takePendingOutput(): Uint8Array | null {
    if (this.pendingOutputBytes === 0) return null;
    const merged = new Uint8Array(this.pendingOutputBytes);
    let offset = 0;
    for (const part of this.pendingOutput) {
      merged.set(part, offset);
      offset += part.byteLength;
    }
    this.pendingOutput = [];
    this.pendingOutputBytes = 0;
    return merged;
  }

  /** Retain the batch in scrollback under the next dense sequence. */
  private retainPendingOutput(): Uint8Array | null {
    const merged = this.takePendingOutput();
    if (!merged) return null;
    this.seq += 1;
    this.ring.append(this.seq, merged);
    return merged;
  }

  /** Merge the open batch into one ring entry and one published frame. */
  private drainPendingOutput(): void {
    const merged = this.retainPendingOutput();
    if (!merged) return;
    this.publish({
      type: 'terminal.output',
      sessionId: this.sessionId,
      timestamp: this.now(),
      payload: {
        terminalId: this.id,
        seq: this.seq,
        data: Buffer.from(merged).toString('base64'),
      },
    });
  }

  // Contained for the same reason as onData: onExit runs inside the
  // proc.exited .then() callback, where a throw becomes an unhandled
  // rejection — a process-level fault — with no PTY subsystem in between.
  private readonly onExit = laneWrap(
    'terminal.pty-exit',
    (code: number | null, signal: string | null): void => {
      if (this.status === 'exited') return;
      this.status = 'exited';
      this.exitCode = code;
      this.signal = signal;
      this.exitedAt = this.now();
      // Drain ahead of the exit event: bytes already read from the PTY must
      // reach the client before the terminal frame, never after it — output
      // that overtakes the exit is both visually wrong and unordered against
      // the dense sequence the client resyncs on.
      if (this.outputFlushTimer) {
        clearTimeout(this.outputFlushTimer);
        this.outputFlushTimer = null;
      }
      this.drainPendingOutput();
      try {
        this.terminal?.close();
      } catch {
        /* already closed */
      }
      this.terminal = null;
      this.publish({
        type: 'terminal.exit',
        sessionId: this.sessionId,
        timestamp: this.now(),
        payload: { terminalId: this.id, exitCode: code, signal },
      });
      terminalLog.info({ terminalId: this.id, exitCode: code, signal }, 'Terminal exited');
    },
  );

  /** Writes keystrokes to the PTY. Returns false once the shell has exited. */
  write(data: string): boolean {
    if (this.status !== 'running' || !this.terminal) return false;
    this.terminal.write(data);
    return true;
  }

  resize(cols: number, rows: number): boolean {
    if (this.status !== 'running' || !this.terminal) return false;
    this.cols = clampCols(cols);
    this.rows = clampRows(rows);
    this.terminal.resize(this.cols, this.rows);
    return true;
  }

  private clearManualHangupTimer(): void {
    if (this.manualHangupTimer !== null) {
      clearTimeout(this.manualHangupTimer);
      this.manualHangupTimer = null;
    }
  }

  private closePendingManualTerminal(): void {
    const owned = this.pendingManualTerminal;
    if (!owned) return;
    try {
      owned.close();
      if (this.pendingManualTerminal === owned) this.pendingManualTerminal = null;
    } catch {
      // Retain this same handle only for the bounded retry/exit cleanup.
    }
  }

  /** Close this terminal's actual PTY first. POSIX controlling-terminal
   * hangup and the interactive shell's existing job control can notify
   * its own background jobs before we kill the parent. Never enumerate or
   * signal discovered descendants, process groups, or arbitrary PIDs.
   * Detached/disowned or HUP-ignoring descendants may outlive the shell. */
  private requestManualHangup(): void {
    if (this.manualHangupRequested || this.procSettled || this.status !== 'running') return;
    this.manualHangupRequested = true;
    const proc = this.proc;
    this.pendingManualTerminal = this.terminal;
    this.terminal = null; // reject input/resize while closing
    this.closePendingManualTerminal();
    if (!proc) return;
    const stillOwned = () => this.proc === proc && !this.procSettled && this.status === 'running';
    const schedule = (fn: () => void) => {
      if (!stillOwned()) return;
      this.manualHangupTimer = setTimeout(() => {
        this.manualHangupTimer = null;
        if (stillOwned()) fn();
      }, MANUAL_TERMINAL_HANGUP_GRACE_MS);
    };
    schedule(() => {
      // If the PTY hangup did not settle the shell, retry only the same
      // owned PTY and give its exact process handle a chance to handle HUP.
      this.closePendingManualTerminal();
      try {
        proc.kill('SIGHUP');
      } catch {
        /* already gone */
      }
      schedule(() => {
        this.closePendingManualTerminal();
        try {
          proc.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      });
    });
  }

  /** Sends a signal to the shell. An explicit native manual terminal shutdown
   * uses its owned PTY hangup first; Ctrl+C and other signals remain unchanged.
   * Exit is reported through the actual subprocess exit event. */
  kill(signal: NodeJS.Signals = 'SIGTERM'): void {
    if (this.status !== 'running') return;
    if (this.gracefulManualHangup && ['SIGTERM', 'SIGHUP', 'SIGKILL'].includes(signal)) {
      this.requestManualHangup();
      return;
    }
    this.proc?.kill(signal);
  }

  /** Teardown used when the owning chat is deleted or the backend stops. */
  dispose(): void {
    if (this.gracefulManualHangup) {
      if (this.disposed) return;
      this.disposed = true;
    }
    if (this.outputFlushTimer) {
      clearTimeout(this.outputFlushTimer);
      this.outputFlushTimer = null;
    }
    // No live delivery survives a teardown, but the bytes already read still
    // belong to the scrollback a resync would serve.
    this.retainPendingOutput();
    if (this.gracefulManualHangup && this.status === 'running') {
      this.requestManualHangup();
      return;
    }
    if (this.status === 'running') {
      try {
        this.proc?.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }
    try {
      this.terminal?.close();
    } catch {
      /* already closed */
    }
    this.terminal = null;
  }

  scrollback(): TerminalScrollback {
    const snap = this.ring.snapshot(this.seq);
    return {
      terminalId: this.id,
      fromSeq: snap.fromSeq,
      throughSeq: snap.throughSeq,
      data: Buffer.from(snap.bytes).toString('base64'),
      truncated: snap.truncated,
    };
  }

  /** Retained output as plain bytes, for agent reads. */
  retainedBytes(): Uint8Array {
    return this.ring.snapshot(this.seq).bytes;
  }

  info(): TerminalInfo {
    return {
      id: this.id,
      sessionId: this.sessionId,
      scope: this.scope,
      ...(this.preset ? { preset: this.preset } : {}),
      name: this.name,
      cwd: this.cwd,
      shell: this.shell,
      cols: this.cols,
      rows: this.rows,
      status: this.status,
      exitCode: this.exitCode,
      signal: this.signal,
      createdAt: this.createdAt,
      exitedAt: this.exitedAt,
      lastSeq: this.seq,
    };
  }
}
