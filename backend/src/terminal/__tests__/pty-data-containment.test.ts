import { afterEach, describe, expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import type { WSMessage } from '@koryphaios/shared';
import { resetLanesForTesting } from '../../runtime/lanes';
import { TerminalSession } from '../terminal-session';

const sessions: TerminalSession[] = [];

afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose();
  resetLanesForTesting();
});

function spawnSession(publish: (message: WSMessage) => void): TerminalSession {
  const session = new TerminalSession({
    id: `t-${sessions.length + 1}`,
    sessionId: 's1',
    scope: 'chat',
    name: 'test',
    cwd: tmpdir(),
    command: '/bin/sleep',
    args: ['30'],
    cols: 80,
    rows: 24,
    publish,
  });
  sessions.push(session);
  return session;
}

// The PTY `data` callback path is private; the runtime invokes it through the
// same `onData` seam the Bun.Terminal options wired in the constructor use.
function feedData(session: TerminalSession, bytes: Uint8Array): void {
  (session as unknown as { onData(b: Uint8Array): void }).onData(bytes);
}

async function until(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await Bun.sleep(10);
  }
}

describe('PTY onData fault containment', () => {
  test('a throwing publisher does not escape onData and the ring keeps the bytes', () => {
    const term = spawnSession(() => {
      throw new Error('publish boom');
    });

    const seqBefore = term.lastSeq;
    expect(() => feedData(term, new Uint8Array([65, 66]))).not.toThrow();
    expect(term.lastSeq).toBe(seqBefore + 1);

    // Publish failed but the chunk was appended to the ring first — a
    // reconnecting client still restores 'AB' from scrollback.
    expect(new TextDecoder().decode(term.retainedBytes())).toContain('AB');
  });

  test('normal delivery still works for a healthy publisher', () => {
    const published: WSMessage[] = [];
    const term = spawnSession((message) => published.push(message));

    expect(() => feedData(term, new Uint8Array([67]))).not.toThrow();
    const output = published.find((m) => m.type === 'terminal.output');
    expect(output).toBeDefined();
    expect(
      Buffer.from((output!.payload as { data: string }).data, 'base64').toString('utf8'),
    ).toBe('C');
  });

  test('a throwing publisher on exit is contained too — no unhandled rejection', async () => {
    const term = spawnSession(() => {
      throw new Error('publish boom');
    });
    term.dispose();
    // The exit event fires through proc.exited.then(); if the publish throw
    // escaped it would be an unhandled rejection. The status still records.
    await until(() => !term.isRunning);
    expect(term.info().status).toBe('exited');
  });
});
