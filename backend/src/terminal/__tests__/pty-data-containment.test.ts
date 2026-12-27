import { afterEach, describe, expect, test } from 'bun:test';
import { isWindows } from '../../runtime/platform';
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

describe.skipIf(isWindows())('PTY onData fault containment', () => {
  test('a throwing publisher does not escape onData and the ring keeps the bytes', async () => {
    const term = spawnSession(() => {
      throw new Error('publish boom');
    });

    const seqBefore = term.lastSeq;
    expect(() => feedData(term, new Uint8Array([65, 66]))).not.toThrow();
    // Delivery is batched: the flush fires on the output window, and the
    // throwing publish inside it must be contained the same way a throwing
    // publish inside onData was — nothing escapes, nothing wedges the batcher.
    await until(() => term.lastSeq === seqBefore + 1);

    // Publish failed but the chunk was appended to the ring first — a
    // reconnecting client still restores 'AB' from scrollback.
    expect(new TextDecoder().decode(term.retainedBytes())).toContain('AB');

    // A later batch must still flush: the failure is contained per flush,
    // never latched into the lane.
    expect(() => feedData(term, new Uint8Array([67]))).not.toThrow();
    await until(() => term.lastSeq === seqBefore + 2);
    expect(new TextDecoder().decode(term.retainedBytes())).toContain('ABC');
  });

  test('normal delivery still works for a healthy publisher', async () => {
    const published: WSMessage[] = [];
    const term = spawnSession((message) => published.push(message));

    expect(() => feedData(term, new Uint8Array([67]))).not.toThrow();
    await until(() => published.some((m) => m.type === 'terminal.output'));
    const output = published.find((m) => m.type === 'terminal.output');
    expect(output).toBeDefined();
    expect(Buffer.from((output!.payload as { data: string }).data, 'base64').toString('utf8')).toBe(
      'C',
    );
  });

  test('chunks inside one flush window merge into a single dense-sequenced frame', async () => {
    const published: WSMessage[] = [];
    const term = spawnSession((message) => published.push(message));

    const seqBefore = term.lastSeq;
    feedData(term, new Uint8Array([65]));
    feedData(term, new Uint8Array([66]));
    feedData(term, new Uint8Array([67]));
    await until(() => published.some((m) => m.type === 'terminal.output'));

    const outputs = published.filter((m) => m.type === 'terminal.output');
    expect(outputs).toHaveLength(1);
    const payload = outputs[0]!.payload as { seq: number; data: string };
    expect(Buffer.from(payload.data, 'base64').toString('utf8')).toBe('ABC');
    // The sequence numbers flushes, not raw chunks: exactly one increment for
    // the merged frame keeps the client-visible sequence dense.
    expect(payload.seq).toBe(seqBefore + 1);
    expect(term.lastSeq).toBe(seqBefore + 1);
  });

  test('buffered output is published before the exit event', async () => {
    const published: WSMessage[] = [];
    const term = spawnSession((message) => published.push(message));

    feedData(term, new Uint8Array([68]));
    // Exiting inside the open flush window must not strand or reorder the
    // buffered bytes: the drain runs ahead of terminal.exit. kill() (not
    // dispose()) takes the natural exit path — teardown intentionally drops
    // live delivery because the owning chat is already gone.
    term.kill('SIGKILL');
    await until(() => published.some((m) => m.type === 'terminal.exit'));
    const outputIndex = published.findIndex((m) => m.type === 'terminal.output');
    const exitIndex = published.findIndex((m) => m.type === 'terminal.exit');
    expect(outputIndex).toBeGreaterThanOrEqual(0);
    expect(exitIndex).toBeGreaterThan(outputIndex);
    expect(
      Buffer.from((published[outputIndex]!.payload as { data: string }).data, 'base64').toString(
        'utf8',
      ),
    ).toBe('D');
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
