// Tests for the shared SIGTERM → grace → SIGKILL termination discipline used
// by every CLI provider inference-stream child (devin / claude / codex).
//
// The fakes model the loosest handle shape the providers actually hand over:
// pid, kill(), exitCode, and an .exited promise — the same surface the replay
// harness exposes (backend/src/providers/replay/replay-process.ts).

import { describe, expect, it } from 'bun:test';
import { terminateChildProcess } from '../terminate-child';
import { isWindows } from '../../runtime/platform';

class FakeChild {
  pid: number | undefined;
  exitCode: number | null = null;
  signalCode: string | null = null;
  readonly killCalls: Array<string | number | undefined> = [];
  unrefCount = 0;
  readonly exited: Promise<number | null>;
  private resolveExited!: (code: number | null) => void;

  constructor(pid?: number) {
    this.pid = pid;
    this.exited = new Promise((resolve) => (this.resolveExited = resolve));
  }

  kill(signal?: string | number): boolean {
    this.killCalls.push(signal);
    return true;
  }

  /** Simulate process exit: set exitCode and settle the .exited promise. */
  exit(code: number | null = 0): void {
    this.exitCode = code;
    this.resolveExited(code);
  }

  unref(): void {
    this.unrefCount++;
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('terminateChildProcess', () => {
  it('sends SIGTERM first and does not escalate when the child exits within grace', async () => {
    const child = new FakeChild();
    const task = terminateChildProcess(child, { graceMs: 250, reapTimeoutMs: 100 });
    await sleep(30); // exit lands well inside the grace window
    child.exit(0);
    await task;
    expect(child.killCalls).toEqual(['SIGTERM']);
    expect(child.unrefCount).toBe(0);
  });

  it('returns immediately without signalling an already-exited child', async () => {
    const child = new FakeChild();
    child.exit(0);
    await terminateChildProcess(child, { graceMs: 50, reapTimeoutMs: 50 });
    expect(child.killCalls).toEqual([]);
  });

  it('escalates to SIGKILL after the grace window when exit never comes', async () => {
    const child = new FakeChild();
    const started = Date.now();
    // Child never exits: the call must still resolve — bounded, never hanging.
    await terminateChildProcess(child, { graceMs: 60, reapTimeoutMs: 120 });
    expect(child.killCalls).toEqual(['SIGTERM', 'SIGKILL']);
    // Zombie accepted over hanging: the handle is unref'd and we return.
    expect(child.unrefCount).toBe(1);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('waits out the reap window after SIGKILL and returns when the exit lands', async () => {
    const child = new FakeChild();
    const task = terminateChildProcess(child, { graceMs: 50, reapTimeoutMs: 400 });
    // Exit after the SIGKILL escalation but inside the reap window.
    setTimeout(() => child.exit(null), 150).unref();
    await task;
    expect(child.killCalls).toEqual(['SIGTERM', 'SIGKILL']);
    expect(child.unrefCount).toBe(0);
  });

  it('never throws when kill() itself throws', async () => {
    const child = new FakeChild();
    child.kill = () => {
      throw new Error('already gone');
    };
    // Must resolve, not reject, even though every signal attempt throws.
    await terminateChildProcess(child, { graceMs: 40, reapTimeoutMs: 60 });
    expect(child.unrefCount).toBe(1);
  });

  it('never throws on a minimal handle with no exit reporting at all', async () => {
    const child = { pid: undefined } as Parameters<typeof terminateChildProcess>[0];
    await terminateChildProcess(child, { graceMs: 40, reapTimeoutMs: 60 });
  });

  it('is idempotent — concurrent calls share a single escalation', async () => {
    const child = new FakeChild();
    const first = terminateChildProcess(child, { graceMs: 60, reapTimeoutMs: 120 });
    const second = terminateChildProcess(child, { graceMs: 60, reapTimeoutMs: 120 });
    await Promise.all([first, second]);
    expect(child.killCalls).toEqual(['SIGTERM', 'SIGKILL']);
  });

  it('signals the POSIX process group before the direct child, in both stages', async () => {
    if (isWindows()) return; // no negative-pid group kill on Windows
    const child = new FakeChild(12345);
    const calls: string[] = [];
    const directKill = child.kill.bind(child);
    child.kill = (signal) => {
      calls.push(`direct:${signal}`);
      return directKill(signal);
    };
    await terminateChildProcess(child, {
      graceMs: 60,
      reapTimeoutMs: 120,
      signalProcessGroup: (pid, signal) => calls.push(`group:${pid}:${signal}`),
    });
    expect(calls).toEqual([
      'group:-12345:SIGTERM',
      'direct:SIGTERM',
      'group:-12345:SIGKILL',
      'direct:SIGKILL',
    ]);
  });

  it('still signals the direct child when the process-group signal fails', async () => {
    if (isWindows()) return;
    const child = new FakeChild(12345);
    await terminateChildProcess(child, {
      graceMs: 60,
      reapTimeoutMs: 120,
      signalProcessGroup: () => {
        throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
      },
    });
    expect(child.killCalls).toEqual(['SIGTERM', 'SIGKILL']);
  });
});
