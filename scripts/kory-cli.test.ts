import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const WITHHELD = 'The response was withheld because its generation or review did not complete.';

async function dispatchFixture({
  status,
  terminalReason,
  assistantText,
  timeout = 10,
}: {
  status: 'active' | 'error' | 'terminal';
  terminalReason?: string;
  assistantText?: string;
  timeout?: number;
}) {
  const directory = await mkdtemp(join(tmpdir(), 'kory-cli-test-'));
  const planPath = join(directory, 'plan.json');
  const messages: unknown[] = [];
  const unexpected: string[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request, server) {
      const { pathname } = new URL(request.url);
      const route = `${request.method} ${pathname}`;
      if (route === 'GET /api/health') return Response.json({ ok: true });
      if (route === 'POST /api/auth/session') return Response.json({ bearerToken: 'Bearer test' });
      if (request.headers.get('authorization') !== 'Bearer test') {
        unexpected.push(`Unauthenticated ${route}`);
        return new Response('Missing bearer', { status: 403 });
      }
      switch (route) {
        case 'GET /ws':
          if (server.upgrade(request)) return;
          break;
        case 'POST /api/sessions':
          return Response.json({ data: { id: 'chat' } });
        case 'GET /api/sessions':
          return Response.json({ runStates: [{ sessionId: 'chat', status, terminalReason }] });
        case 'POST /api/messages':
          messages.push(await request.json());
          return Response.json({ ok: true, data: { status: 'processing' } });
        case 'GET /api/messages/chat': {
          const transcript = [];
          if (assistantText && messages.length > 0)
            transcript.push({ role: 'assistant', content: assistantText });
          if (messages.length > 1) transcript.push({ role: 'assistant', content: 'Finished.' });
          return Response.json({ data: { messages: transcript } });
        }
      }
      unexpected.push(route);
      return new Response('Unexpected request', { status: 404 });
    },
    websocket: { message() {} },
  });

  try {
    await writeFile(
      planPath,
      JSON.stringify({
        agents: [{ id: 'agent', prompt: 'Do the task.' }],
        model: 'test-provider/test-model',
        reasoning: 'xhigh',
      }),
    );
    // Use the same dispatcher as the packaged CLI, including global flag routing.
    const child = Bun.spawn(
      [
        process.execPath,
        '--no-env-file',
        join(import.meta.dir, 'koryphaios.ts'),
        '--port',
        String(server.port),
        'dispatch',
        '--plan',
        planPath,
        '--out',
        directory,
        '--timeout',
        String(timeout),
      ],
      {
        cwd: directory,
        env: { KORYPHAIOS_HOST: '127.0.0.1', KORYPHAIOS_PORT: String(server.port) },
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
        signal: AbortSignal.timeout(13_000),
      },
    );
    const code = await child.exited;
    expect(unexpected).toEqual([]);
    const summary = JSON.parse(await readFile(join(directory, 'SUMMARY.json'), 'utf8'));
    return { code, summary, messages };
  } finally {
    await server.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
}

const initialSend = {
  sessionId: 'chat',
  content: 'Do the task.',
  action: 'send',
  model: 'test-provider:test-model',
  reasoningLevel: 'xhigh',
  clientMessageId: expect.stringMatching(/^cli_[a-f0-9]{32}$/),
};

test.concurrent(
  'dispatch preserves the selected model and reasoning on a withheld-response continuation',
  async () => {
    const { code, summary, messages } = await dispatchFixture({
      status: 'terminal',
      terminalReason: 'completed',
      assistantText: WITHHELD,
    });
    expect(code).toBe(0);
    expect(summary).toMatchObject({ finished: 1, failed: 0 });
    expect(messages).toEqual([
      initialSend,
      { ...initialSend, content: expect.stringContaining('Continue the task') },
    ]);
    const [first, second] = messages as Array<{ clientMessageId: string }>;
    expect(second!.clientMessageId).not.toBe(first!.clientMessageId);
  },
  15_000,
);

test.concurrent(
  'dispatch reports a stopped run even when its transcript includes a withheld notice',
  async () => {
    const { code, summary, messages } = await dispatchFixture({
      status: 'terminal',
      terminalReason: 'cancelled_by_user',
      assistantText: WITHHELD,
    });
    expect(code).toBe(1);
    expect(summary).toMatchObject({
      finished: 0,
      failed: 1,
      results: [{ ok: false, status: 'terminal', error: 'cancelled_by_user' }],
    });
    expect(messages).toEqual([initialSend]);
  },
  15_000,
);

test.concurrent(
  'dispatch reports a provider error without sending a continuation',
  async () => {
    const { code, summary, messages } = await dispatchFixture({
      status: 'error',
      assistantText: WITHHELD,
    });
    expect(code).toBe(1);
    expect(summary).toMatchObject({
      finished: 0,
      failed: 1,
      results: [{ ok: false, status: 'error', error: 'run ended with error' }],
    });
    expect(messages).toEqual([initialSend]);
  },
  15_000,
);

test.concurrent(
  'dispatch reports a timeout without sending a continuation',
  async () => {
    const { code, summary, messages } = await dispatchFixture({
      status: 'active',
      assistantText: 'Still working.',
      timeout: 1,
    });
    expect(code).toBe(1);
    expect(summary).toMatchObject({
      finished: 0,
      failed: 1,
      results: [{ ok: false, status: 'timeout', error: 'timed out after 1s' }],
    });
    expect(messages).toEqual([initialSend]);
  },
  15_000,
);

test.concurrent(
  'terminal Freebuff bridge failure is surfaced without assistant output or retry',
  async () => {
    const reason =
      'Freebuff PTY failed during bridge staging. No private diagnostic output was retained.';
    const { code, summary, messages } = await dispatchFixture({
      status: 'terminal',
      terminalReason: reason,
    });
    expect(code).toBe(1);
    expect(summary).toMatchObject({
      finished: 0,
      failed: 1,
      results: [{ ok: false, status: 'terminal', error: reason }],
    });
    expect(messages).toEqual([initialSend]);
  },
  15_000,
);

test.concurrent(
  'terminal failure with partial assistant text is not a completed result',
  async () => {
    const reason =
      'Freebuff PTY failed during bridge staging. No private diagnostic output was retained.';
    const { code, summary, messages } = await dispatchFixture({
      status: 'terminal',
      terminalReason: reason,
      assistantText: 'I started the task.',
    });
    expect(code).toBe(1);
    expect(summary).toMatchObject({
      finished: 0,
      failed: 1,
      results: [{ ok: false, status: 'terminal', error: reason }],
    });
    expect(messages).toEqual([initialSend]);
  },
  15_000,
);
