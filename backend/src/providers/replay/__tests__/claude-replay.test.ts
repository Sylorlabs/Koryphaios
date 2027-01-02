// Drives the real ClaudeCodeProvider through a recorded (synthetic) stream-json turn.
// Only the child process is replaced. The model-catalog probe and effort probe go
// through the same seam, so no real `claude` binary runs.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import type { ProviderConfig } from '@koryphaios/shared';
import { ClaudeCodeProvider, __resetClaudeCodeModelCacheForTesting } from '../../claude-code';
import type { ProviderEvent, StreamRequest } from '../../types';
import { createReplaySpawn } from '../replay-process';
import { loadTranscript, type TranscriptFrame } from '../transcript';
import { createCliSandbox, type CliSandbox } from './support';

const FIXTURE = join(import.meta.dir, '..', 'fixtures', 'claude-synthetic-turn.jsonl');
const PROMPT = 'List the files in src/ and summarise main.ts';

let sandbox: CliSandbox;

beforeAll(() => {
  sandbox = createCliSandbox(['claude']);
});

afterAll(() => {
  sandbox.dispose();
});

beforeEach(() => {
  __resetClaudeCodeModelCacheForTesting();
});

async function collect(events: AsyncIterable<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

function request(): StreamRequest {
  return {
    model: 'opus',
    systemPrompt: '',
    messages: [{ role: 'user', content: PROMPT }],
    workingDirectory: sandbox.workdir,
  };
}

const SYNTHETIC_PRIVATE_WRITE_MARKER = 'SYNTHETIC_PRIVATE_STDIN_ERROR_DETAIL';
const SYNTHETIC_REPLAY_EXIT_GATE = 'SYNTHETIC_REPLAY_EXIT_GATE';

function syntheticPipeError(): Error {
  return Object.assign(new Error(SYNTHETIC_PRIVATE_WRITE_MARKER), { code: 'EPIPE' });
}

type OwnedPendingInput = {
  stdin: Writable;
  settle(error?: Error): void;
};

// Replace only the replay turn's stdin with a real writable whose completion
// is controlled by this test. The replay child, stdout parser and cleanup are
// otherwise unchanged. Do not carry the replay helper's swallowing listener
// onto the new stream; the provider must own the error observation itself.
function controlledPrivateInputReplay(
  frames: TranscriptFrame[] = [{ t: 0, stream: 'stdin-expect', match: PROMPT }],
  throwSynchronously = false,
  retainReplayStderrUntilDestroy = false,
) {
  const transcript = loadTranscript(FIXTURE);
  const replay = createReplaySpawn((_command, args) =>
    args.includes('--include-partial-messages') ? { ...transcript, frames } : null,
  );
  let resolveWrite!: (write: OwnedPendingInput) => void;
  let turnInput: Writable | undefined;
  let replayInput: Writable | undefined;
  let retainedStderr: Readable | undefined;
  let retainedStderrClosed: Promise<void> | undefined;
  const started = new Promise<OwnedPendingInput>((resolve) => {
    resolveWrite = resolve;
  });
  const spawnChild = (
    command: string,
    args: readonly string[] = [],
    options?: Parameters<typeof replay>[2],
  ) => {
    const child = replay(command, args, options);
    if (args.includes('--include-partial-messages')) {
      if (!child.stdin) throw new Error('Expected the original synthetic replay stdin');
      replayInput = child.stdin;
      if (retainReplayStderrUntilDestroy) {
        // An owned real Readable can end normally without auto-destroying.
        // Its later close then witnesses the provider's actual termination
        // cleanup, independently of the replay's normal exit event.
        const stderr = new Readable({ autoDestroy: false, read() {} });
        retainedStderr = stderr;
        retainedStderrClosed = new Promise((resolve) => stderr.once('close', () => resolve()));
        child.stderr?.destroy();
        Object.defineProperty(child, 'stderr', { value: stderr });
      }
      const stdin = new Writable({
        write(_chunk, _encoding, callback) {
          resolveWrite({ stdin, settle: (error) => callback(error) });
        },
      });
      expect(stdin.listenerCount('error')).toBe(0);
      if (throwSynchronously) {
        Object.defineProperty(stdin, 'end', {
          value: () => {
            throw syntheticPipeError();
          },
        });
      }
      turnInput = stdin;
      Object.defineProperty(child, 'stdin', { value: stdin });
    }
    return child;
  };

  return {
    spawnChild,
    started,
    input(): Writable {
      if (!turnInput) throw new Error('Expected an owned synthetic turn input');
      return turnInput;
    },
    // This is an independent, inert replay lifecycle gate, not a second
    // delivery to the actual test-owned private input. Only the terminal
    // provider-error fixture uses it to prove an early late write did not kill.
    releaseReplayExitGate(): void {
      if (!replayInput) throw new Error('Expected the original synthetic replay input');
      replayInput.end(SYNTHETIC_REPLAY_EXIT_GATE, 'utf8');
    },
    turnKilled(): boolean {
      const turn = replay.calls.find((call) => call.args.includes('--include-partial-messages'));
      expect(turn).toBeDefined();
      return turn!.child.killed;
    },
    turnExitCode(): number | null {
      const turn = replay.calls.find((call) => call.args.includes('--include-partial-messages'));
      expect(turn).toBeDefined();
      return turn!.child.exitCode;
    },
    async waitForTurnExit(): Promise<number | null> {
      const turn = replay.calls.find((call) => call.args.includes('--include-partial-messages'));
      expect(turn).toBeDefined();
      return turn!.child.exited;
    },
    async waitForNormalExitThenStderrTeardown(): Promise<void> {
      const turn = replay.calls.find((call) => call.args.includes('--include-partial-messages'));
      const stderr = retainedStderr;
      const closed = retainedStderrClosed;
      if (!turn || !stderr || !closed) {
        throw new Error('Expected the owned retained-stderr fixture');
      }
      expect(await turn.child.exited).toBe(0);
      expect(turn.child.stdout.readableEnded).toBe(true);
      expect(stderr.readableEnded).toBe(true);
      await closed;
      expect(stderr.destroyed).toBe(true);
      expect(turn.child.killed).toBe(false);
    },
  };
}

function waitForInputClose(stdin: Writable): Promise<void> {
  return new Promise((resolve) => stdin.once('close', () => resolve()));
}

function assertPrivateInputFailure(events: ProviderEvent[]): void {
  expect(events.some((event) => event.type === 'complete')).toBe(false);
  const errors = events.filter((event) => event.type === 'error');
  expect(errors).toHaveLength(1);
  expect(errors[0]!.error).toContain('EPIPE');
  expect(errors[0]!.error).not.toContain(SYNTHETIC_PRIVATE_WRITE_MARKER);
}

function syntheticToolCompletionFrames(keepAlive: boolean): TranscriptFrame[] {
  // The actual parser creates and clears a real pending tool entry. No tool
  // is run: these are only fixed synthetic stream events.
  return [
    {
      t: 0,
      stream: 'stdout',
      data:
        JSON.stringify({
          type: 'assistant',
          message: { content: [{ type: 'tool_use', id: 'fixture-tool', name: 'SyntheticTool' }] },
        }) + '\n',
    },
    {
      t: 1,
      stream: 'stdout',
      data: JSON.stringify({ type: 'result', subtype: 'success', stop_reason: 'tool_use' }) + '\n',
    },
    {
      t: 2,
      stream: 'stdout',
      data:
        JSON.stringify({
          type: 'user',
          message: {
            content: [
              { type: 'tool_result', tool_use_id: 'fixture-tool', content: 'synthetic result' },
            ],
          },
        }) + '\n',
    },
    keepAlive ? { t: 3, stream: 'stdin-expect', match: PROMPT } : { t: 3, stream: 'exit', code: 0 },
  ];
}

describe('claude replay through ClaudeCodeProvider', () => {
  test('resolves saved picker IDs on cold startup and never sends stale handles to Claude', async () => {
    const transcript = loadTranscript(FIXTURE);
    const reply = {
      type: 'control_response',
      response: { response: { models: [{ value: 'opus', resolvedModel: 'claude-opus-4-1' }] } },
    };
    const spawnChild = createReplaySpawn((_command, args) => {
      if (args.includes('--input-format')) {
        return {
          ...transcript,
          frames: [
            { t: 0, stream: 'stdin-expect', match: 'initialize' },
            { t: 1, stream: 'stdout', data: JSON.stringify(reply) + '\n' },
            { t: 2, stream: 'exit', code: 0 },
          ],
        };
      }
      return args.includes('--include-partial-messages') ? transcript : null;
    });
    const provider = new ClaudeCodeProvider(
      { name: 'claude' } as ProviderConfig,
      spawnChild as never,
    );
    const run = (model: string) => collect(provider.streamResponse({ ...request(), model }));
    expect((await run('claude-code-claude-opus-4-1')).at(-1)?.type).toBe('complete');
    expect(await run('claude-code-claude-opus-4-0')).toMatchObject([{ type: 'error' }]);
    const turns = spawnChild.calls.filter((call) =>
      call.args.includes('--include-partial-messages'),
    );
    expect(turns).toHaveLength(1);
    expect(turns[0].args[turns[0].args.indexOf('--model') + 1]).toBe('claude-opus-4-1');
  });

  const alternate = { model: 'claude-sonnet-4-5' };
  for (const [name, envelope] of [
    ['init', { type: 'system', subtype: 'init', ...alternate }],
    [
      'message_start',
      { type: 'stream_event', event: { type: 'message_start', message: alternate } },
    ],
    ['assistant', { type: 'assistant', message: alternate }],
    ['different version', { type: 'assistant', message: { model: 'claude-opus-4-0' } }],
  ] as const) {
    test(`stops a root model substitution reported by ${name}`, async () => {
      const transcript = loadTranscript(FIXTURE);
      transcript.frames.unshift({ t: 0, stream: 'stdout', data: JSON.stringify(envelope) + '\n' });
      const spawnChild = createReplaySpawn((_command, args) =>
        args.includes('--include-partial-messages') ? transcript : null,
      );
      const provider = new ClaudeCodeProvider(
        { name: 'claude' } as ProviderConfig,
        spawnChild as never,
      );
      const model = name === 'init' ? 'opus' : 'claude-opus-4-1';
      const events = await collect(provider.streamResponse({ ...request(), model }));
      expect(events).toMatchObject([{ type: 'error', errorTransient: false }]);
    });
  }

  test('allows version dates and long-context markers, ignoring helper models', async () => {
    const transcript = loadTranscript(FIXTURE);
    const helper = { type: 'assistant', parent_tool_use_id: 'tool', message: alternate };
    const root = { type: 'assistant', message: { model: 'claude-opus-4-1-20250805' } };
    transcript.frames.unshift({
      t: 0,
      stream: 'stdout',
      data: [helper, root].map((m) => JSON.stringify(m) + '\n').join(''),
    });
    const spawnChild = createReplaySpawn((_command, args) =>
      args.includes('--include-partial-messages') ? transcript : null,
    );
    const provider = new ClaudeCodeProvider(
      { name: 'claude' } as ProviderConfig,
      spawnChild as never,
    );
    const events = await collect(
      provider.streamResponse({ ...request(), model: 'claude-opus-4-1[1m]' }),
    );
    expect(events.at(-1)?.type).toBe('complete');
  });

  test('streams early text and reconciles each later assistant message', async () => {
    const transcript = loadTranscript(FIXTURE);
    const begin = {
      type: 'stream_event',
      event: { type: 'message_start', message: { id: 'progress' } },
    };
    const delta = (text: string) => ({
      type: 'stream_event',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    });
    const snapshot = (uuid: string, text: string, id = uuid) => ({
      type: 'assistant',
      uuid,
      message: { id, content: [{ type: 'text', text }] },
    });
    const events = [
      begin,
      delta('I will check.'),
      snapshot('progress', 'I will check.'),
      { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
      {
        type: 'stream_event',
        event: { type: 'content_block_start', index: 1, content_block: { type: 'text' } },
      },
      snapshot('next', 'I found it.', 'progress'),
      { type: 'stream_event', event: { type: 'content_block_stop', index: 1 } },
      snapshot('next', 'I found it.', 'progress'),
      delta('The answer'),
      snapshot('answer', 'The answer is ready.'),
      { type: 'result', stop_reason: 'end_turn' },
    ];
    const frames: TranscriptFrame[] = [
      { t: 0, stream: 'stdin-expect', match: PROMPT },
      ...events.map((event, index) => ({
        t: index < 2 ? 0 : 500,
        stream: 'stdout' as const,
        data: `${JSON.stringify(event)}\n`,
      })),
      { t: 500, stream: 'exit', code: 0 },
    ];
    const spawnChild = createReplaySpawn(
      (_command, args) =>
        args.includes('--include-partial-messages') ? { ...transcript, frames } : null,
      { realtime: true },
    );
    const provider = new ClaudeCodeProvider(
      { name: 'claude' } as ProviderConfig,
      spawnChild as never,
    );
    const stream = provider.streamResponse(request());
    const first = await stream.next();
    expect(first.value).toEqual({ type: 'content_delta', content: 'I will check.' });
    expect(
      spawnChild.calls.find((call) => call.args.includes('--include-partial-messages'))?.child
        .exitCode,
    ).toBeNull();
    expect(await collect(stream)).toEqual([
      { type: 'thinking_stop' },
      { type: 'content_delta', content: 'I found it.' },
      { type: 'content_delta', content: 'The answer' },
      { type: 'content_delta', content: ' is ready.' },
      { type: 'complete', finishReason: 'end_turn' },
    ]);
  });

  test('opens and closes a redacted reasoning phase even when it has no visible text', async () => {
    const transcript = loadTranscript(FIXTURE);
    const frames: TranscriptFrame[] = [
      { t: 0, stream: 'stdin-expect', match: PROMPT },
      ...[
        {
          type: 'stream_event',
          event: {
            type: 'content_block_start',
            index: 0,
            content_block: { type: 'redacted_thinking' },
          },
        },
        {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'thinking_delta', thinking: '', estimated_tokens: 90 },
          },
        },
        { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
        {
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            index: 1,
            delta: { type: 'text_delta', text: 'Finished.' },
          },
        },
        { type: 'result', stop_reason: 'end_turn' },
      ].map((event, index) => ({
        t: index + 1,
        stream: 'stdout' as const,
        data: `${JSON.stringify(event)}\n`,
      })),
      { t: 6, stream: 'exit', code: 0 },
    ];
    const spawnChild = createReplaySpawn((_command, args) =>
      args.includes('--include-partial-messages') ? { ...transcript, frames } : null,
    );
    const provider = new ClaudeCodeProvider(
      { name: 'claude' } as ProviderConfig,
      spawnChild as never,
    );
    const events = await collect(provider.streamResponse(request()));
    expect(events).toEqual([
      { type: 'thinking_delta', thinking: '', started: true },
      { type: 'thinking_delta', thinking: '', thinkingTokens: 90 },
      { type: 'thinking_stop' },
      { type: 'content_delta', content: 'Finished.' },
      { type: 'complete', finishReason: 'end_turn' },
    ]);
  });

  test('normalizes a recorded stream-json turn into ordered events', async () => {
    const transcript = loadTranscript(FIXTURE);
    // Only the real turn carries --include-partial-messages. Probes get no recording (exit 127).
    const spawnChild = createReplaySpawn((_command, args) =>
      args.includes('--include-partial-messages') ? transcript : null,
    );
    const provider = new ClaudeCodeProvider(
      { name: 'claude' } as ProviderConfig,
      spawnChild as never,
    );

    const events = await collect(provider.streamResponse(request()));

    expect(events.map((event) => event.type)).toEqual([
      'cli_commands',
      'usage_update',
      'thinking_delta',
      'tool_executed',
      'thinking_delta',
      'content_delta',
      'content_delta',
      'usage_update',
      'complete',
    ]);
    expect(events[0]).toMatchObject({ type: 'cli_commands' });
    expect(events[1]).toEqual({
      type: 'usage_update',
      tokensIn: 2100,
      tokensOut: 1,
      tokensCache: 1800,
      tokensCacheRead: 1500,
      tokensCacheWrite: 300,
    });
    expect(events[2]).toEqual({
      type: 'thinking_delta',
      thinking: 'The user wants the file list, so I will run ls first.',
    });
    expect(events[3]).toMatchObject({
      type: 'tool_executed',
      toolName: 'Bash',
      toolInput: JSON.stringify({ command: 'ls src', description: 'List the src directory' }),
      toolOutput: 'main.ts\nroutes.ts\nserver.ts',
      isError: false,
    });
    // Wall-clock tool duration is measured, so exact replay equality cannot
    // pin a value; only that a positive duration was reported. (Bun's
    // toMatchObject with an asymmetric matcher mutates the received value,
    // so assert on the number directly.)
    const durationMs = (events[3] as { durationMs?: number }).durationMs;
    expect(typeof durationMs).toBe('number');
    expect(durationMs).toBeGreaterThan(0);
    expect(events[4]).toEqual({
      type: 'thinking_delta',
      thinking: 'main.ts is the entry point, so I will summarise it.',
    });
    expect(events[5]).toEqual({ type: 'content_delta', content: '`main.ts` starts ' });
    expect(events[6]).toEqual({
      type: 'content_delta',
      content: 'the HTTP server and wires in the routes.',
    });
    expect(events[7]).toMatchObject({
      type: 'usage_update',
      tokensIn: 2100,
      tokensOut: 120,
      tokensCacheRead: 1500,
    });
    expect(events[8]).toEqual({ type: 'complete', finishReason: 'end_turn' });
  });

  test('runs the turn with the stream-json argv and sends the prompt on stdin', async () => {
    const transcript = loadTranscript(FIXTURE);
    const spawnChild = createReplaySpawn((_command, args) =>
      args.includes('--include-partial-messages') ? transcript : null,
    );
    const provider = new ClaudeCodeProvider(
      { name: 'claude' } as ProviderConfig,
      spawnChild as never,
    );
    await collect(provider.streamResponse(request()));

    const turn = spawnChild.calls.find((call) => call.args.includes('--include-partial-messages'));
    expect(turn).toBeDefined();
    expect(turn!.command).toBe('claude');
    expect(turn!.args).toEqual(
      expect.arrayContaining(['-p', '--output-format', 'stream-json', '--model', 'opus']),
    );
    expect(turn!.stdin()).toContain(PROMPT);
  });

  test('an asynchronous owned stdin write failure terminates the turn without a private error detail', async () => {
    const fixture = controlledPrivateInputReplay();
    const provider = new ClaudeCodeProvider(
      { name: 'claude' } as ProviderConfig,
      fixture.spawnChild as never,
    );
    const pending = collect(provider.streamResponse(request()));
    const write = await fixture.started;
    expect(fixture.turnExitCode()).toBeNull();
    expect(fixture.turnKilled()).toBe(false);
    const closed = waitForInputClose(write.stdin);
    write.settle(syntheticPipeError());
    const events = await pending;
    await closed;
    expect(await fixture.waitForTurnExit()).toBeNull();
    expect(fixture.turnKilled()).toBe(true);
    assertPrivateInputFailure(events);
  });

  test('a synchronous private stdin end failure follows the same terminal path', async () => {
    const fixture = controlledPrivateInputReplay(undefined, true);
    const provider = new ClaudeCodeProvider(
      { name: 'claude' } as ProviderConfig,
      fixture.spawnChild as never,
    );
    const events = await collect(provider.streamResponse(request()));
    await fixture.waitForTurnExit();
    const stdin = fixture.input();
    const closed = waitForInputClose(stdin);
    stdin.destroy();
    await closed;
    assertPrivateInputFailure(events);
  });

  test('a real parsed complete frame cannot succeed while its private input write fails', async () => {
    const fixture = controlledPrivateInputReplay([
      {
        t: 0,
        stream: 'stdout',
        data: JSON.stringify({ type: 'result', subtype: 'success', is_error: false }) + '\n',
      },
      // Keep the child alive until the failed private input terminates it.
      { t: 1, stream: 'stdin-expect', match: PROMPT },
    ]);
    const provider = new ClaudeCodeProvider(
      { name: 'claude' } as ProviderConfig,
      fixture.spawnChild as never,
    );
    // Observe the actual parser's completion event without replacing or
    // filtering a single event. This is a deterministic barrier before the
    // test rejects the still-pending private write.
    const parser = provider as unknown as {
      mapEnvelope(...args: unknown[]): Generator<ProviderEvent>;
    };
    const actualMap = parser.mapEnvelope.bind(provider);
    let sawParsedComplete!: () => void;
    const parsedComplete = new Promise<void>((resolve) => {
      sawParsedComplete = resolve;
    });
    parser.mapEnvelope = function* (...args: unknown[]): Generator<ProviderEvent> {
      for (const event of actualMap(...args)) {
        if (event.type === 'complete') sawParsedComplete();
        yield event;
      }
    };
    const pending = collect(provider.streamResponse(request()));
    const write = await fixture.started;
    await parsedComplete;
    const closed = waitForInputClose(write.stdin);
    write.settle(syntheticPipeError());
    const events = await pending;
    await closed;
    await fixture.waitForTurnExit();
    assertPrivateInputFailure(events);
  });

  test('the owned stdin observer still contains a delayed write error after abort has finished', async () => {
    const fixture = controlledPrivateInputReplay();
    const provider = new ClaudeCodeProvider(
      { name: 'claude' } as ProviderConfig,
      fixture.spawnChild as never,
    );
    const controller = new AbortController();
    const pending = collect(provider.streamResponse({ ...request(), signal: controller.signal }));
    const write = await fixture.started;
    controller.abort();
    const events = await pending;
    expect(events.some((event) => event.type === 'complete')).toBe(false);
    await fixture.waitForTurnExit();

    // No error listener on the test-owned Writable is installed here. The
    // provider's lifetime observer must still own the asynchronous failure.
    const closed = waitForInputClose(write.stdin);
    write.settle(syntheticPipeError());
    await closed;
  });

  test('a provisional completion does not block draining a pending tool result when stdin never finishes', async () => {
    const fixture = controlledPrivateInputReplay(syntheticToolCompletionFrames(false));
    const provider = new ClaudeCodeProvider(
      { name: 'claude' } as ProviderConfig,
      fixture.spawnChild as never,
    );
    const pending = collect(provider.streamResponse(request()));
    const write = await fixture.started;
    const events = await pending;
    expect(events.map((event) => event.type)).toEqual(['tool_executed', 'error']);
    expect(events[0]).toMatchObject({ toolCallId: 'fixture-tool', toolOutput: 'synthetic result' });
    expect(events[1]?.error).toContain('private input did not finish');
    expect(write.stdin.writableFinished).toBe(false);
    expect(await fixture.waitForTurnExit()).toBe(0);

    const closed = waitForInputClose(write.stdin);
    write.settle(syntheticPipeError());
    await closed;
  });

  test('a deferred success preserves the actual finish reason after input finishes and stdout drains', async () => {
    const fixture = controlledPrivateInputReplay(syntheticToolCompletionFrames(false));
    const provider = new ClaudeCodeProvider(
      { name: 'claude' } as ProviderConfig,
      fixture.spawnChild as never,
    );
    const iterator = provider.streamResponse(request());
    const first = iterator.next();
    const write = await fixture.started;
    expect((await first).value).toMatchObject({
      type: 'tool_executed',
      toolCallId: 'fixture-tool',
      toolOutput: 'synthetic result',
    });
    expect(write.stdin.writableFinished).toBe(false);
    const finished = new Promise<void>((resolve) => write.stdin.once('finish', () => resolve()));
    write.settle();
    await finished;
    expect(await collect(iterator)).toEqual([{ type: 'complete', finishReason: 'tool_use' }]);
    expect(await fixture.waitForTurnExit()).toBe(0);
  });

  test('an actual provider terminal error cannot be replaced or followed by a private write error', async () => {
    const fixture = controlledPrivateInputReplay([
      {
        t: 0,
        stream: 'stdout',
        data:
          JSON.stringify({ type: 'error', error: 'Synthetic provider terminal rejection.' }) + '\n',
      },
      { t: 1, stream: 'stdin-expect', match: SYNTHETIC_REPLAY_EXIT_GATE },
      { t: 2, stream: 'exit', code: 0 },
    ]);
    const provider = new ClaudeCodeProvider(
      { name: 'claude' } as ProviderConfig,
      fixture.spawnChild as never,
    );
    const iterator = provider.streamResponse(request());
    const first = iterator.next();
    const write = await fixture.started;
    const terminal = await first;
    expect(terminal.value).toMatchObject({ type: 'error' });
    expect((terminal.value as ProviderEvent).error).toContain(
      'Synthetic provider terminal rejection',
    );
    const closed = waitForInputClose(write.stdin);
    write.settle(syntheticPipeError());
    await closed;
    expect(fixture.turnKilled()).toBe(false);
    fixture.releaseReplayExitGate();
    expect(await collect(iterator)).toEqual([]);
    expect(await fixture.waitForTurnExit()).toBe(0);
  });

  for (const lateWriteFailure of [false, true]) {
    test(`a genuine nonzero CLI exit preserves stderr refusal with pending stdin (late write failure: ${lateWriteFailure})`, async () => {
      const fixture = controlledPrivateInputReplay([
        {
          t: 0,
          stream: 'stdout',
          data: JSON.stringify({ type: 'system', subtype: 'init', slash_commands: [] }) + '\n',
        },
        { t: 1, stream: 'stderr', data: 'Authentication failed. Please run claude login.\n' },
        { t: 2, stream: 'exit', code: 1 },
      ]);
      const provider = new ClaudeCodeProvider(
        { name: 'claude' } as ProviderConfig,
        fixture.spawnChild as never,
      );
      const iterator = provider.streamResponse(request());
      const first = iterator.next();
      const write = await fixture.started;
      expect((await first).value).toMatchObject({ type: 'cli_commands' });
      // The real replay loop has recorded exit 1 before the consumer resumes
      // from the non-content event. Its genuine stderr must remain decisive.
      expect(fixture.turnExitCode()).toBe(1);
      expect(write.stdin.writableFinished).toBe(false);
      const closed = waitForInputClose(write.stdin);
      if (lateWriteFailure) {
        write.settle(syntheticPipeError());
        await closed;
      }
      const remaining = await collect(iterator);
      expect(remaining.map((event) => event.type)).toEqual(['error']);
      expect(remaining[0]?.error).toContain('authentication failed');
      expect(remaining[0]?.error).toContain('Run "claude login", then reconnect.');
      expect(remaining[0]?.error).not.toContain('EPIPE');
      expect(remaining[0]?.error).not.toContain(SYNTHETIC_PRIVATE_WRITE_MARKER);
      expect(await fixture.waitForTurnExit()).toBe(1);
      expect(fixture.turnKilled()).toBe(false);
      if (!lateWriteFailure) {
        write.settle(syntheticPipeError());
        await closed;
      }
    });
  }

  test('a late private write error after actual exit cannot discard an unread provider refusal', async () => {
    const fixture = controlledPrivateInputReplay([
      {
        t: 0,
        stream: 'stdout',
        data: JSON.stringify({ type: 'system', subtype: 'init', slash_commands: [] }) + '\n',
      },
      {
        t: 1,
        stream: 'stdout',
        data: JSON.stringify({ type: 'error', error: 'Synthetic unread provider refusal.' }) + '\n',
      },
      { t: 2, stream: 'exit', code: 1 },
    ]);
    const provider = new ClaudeCodeProvider(
      { name: 'claude' } as ProviderConfig,
      fixture.spawnChild as never,
    );
    const iterator = provider.streamResponse(request());
    const first = iterator.next();
    const write = await fixture.started;
    expect((await first).value).toMatchObject({ type: 'cli_commands' });
    expect(fixture.turnExitCode()).toBe(1);
    expect(write.stdin.writableFinished).toBe(false);
    const closed = waitForInputClose(write.stdin);
    write.settle(syntheticPipeError());
    await closed;
    const remaining = await collect(iterator);
    expect(remaining.map((event) => event.type)).toEqual(['error']);
    expect(remaining[0]?.error).toContain('Synthetic unread provider refusal');
    expect(remaining[0]?.error).not.toContain('EPIPE');
    expect(remaining[0]?.error).not.toContain(SYNTHETIC_PRIVATE_WRITE_MARKER);
    expect(await fixture.waitForTurnExit()).toBe(1);
    expect(fixture.turnKilled()).toBe(false);
  });

  test('a pending success cannot be restored by input finish after abort', async () => {
    const fixture = controlledPrivateInputReplay(syntheticToolCompletionFrames(true));
    const provider = new ClaudeCodeProvider(
      { name: 'claude' } as ProviderConfig,
      fixture.spawnChild as never,
    );
    const controller = new AbortController();
    const iterator = provider.streamResponse({ ...request(), signal: controller.signal });
    const first = iterator.next();
    const write = await fixture.started;
    expect((await first).value).toMatchObject({
      type: 'tool_executed',
      toolCallId: 'fixture-tool',
    });
    expect(write.stdin.writableFinished).toBe(false);
    controller.abort();
    expect(await fixture.waitForTurnExit()).toBeNull();
    const finished = new Promise<void>((resolve) => write.stdin.once('finish', () => resolve()));
    write.settle();
    await finished;
    expect(write.stdin.writableFinished).toBe(true);
    expect((await collect(iterator)).some((event) => event.type === 'complete')).toBe(false);
  });

  test('the existing idle termination cannot be reversed by a late input finish', async () => {
    const saved = process.env.KORY_TEST_CLAUDE_IDLE_MS;
    process.env.KORY_TEST_CLAUDE_IDLE_MS = '150';
    try {
      const fixture = controlledPrivateInputReplay(syntheticToolCompletionFrames(true));
      const provider = new ClaudeCodeProvider(
        { name: 'claude' } as ProviderConfig,
        fixture.spawnChild as never,
      );
      const iterator = provider.streamResponse(request());
      const first = iterator.next();
      const write = await fixture.started;
      expect((await first).value).toMatchObject({
        type: 'tool_executed',
        toolCallId: 'fixture-tool',
      });
      // The real tool_result cleared the pending tool. The unchanged idle
      // clock terminates this actual replay child without a caller abort.
      expect(write.stdin.writableFinished).toBe(false);
      expect(await fixture.waitForTurnExit()).toBeNull();
      expect(fixture.turnKilled()).toBe(true);
      const finished = new Promise<void>((resolve) => write.stdin.once('finish', () => resolve()));
      write.settle();
      await finished;
      expect(write.stdin.writableFinished).toBe(true);
      const remaining = await collect(iterator);
      expect(remaining.map((event) => event.type)).toEqual(['error']);
      expect(remaining[0]?.error).toContain('private input did not finish');
    } finally {
      if (saved === undefined) delete process.env.KORY_TEST_CLAUDE_IDLE_MS;
      else process.env.KORY_TEST_CLAUDE_IDLE_MS = saved;
    }
  });

  test('a real zero exit cannot restore a pending input success after the existing idle termination', async () => {
    const saved = process.env.KORY_TEST_CLAUDE_IDLE_MS;
    process.env.KORY_TEST_CLAUDE_IDLE_MS = '150';
    try {
      const fixture = controlledPrivateInputReplay(
        [
          {
            t: 0,
            stream: 'stdout',
            data: JSON.stringify({ type: 'system', subtype: 'init', slash_commands: [] }) + '\n',
          },
          { t: 1, stream: 'exit', code: 0 },
        ],
        false,
        true,
      );
      const provider = new ClaudeCodeProvider(
        { name: 'claude' } as ProviderConfig,
        fixture.spawnChild as never,
      );
      const iterator = provider.streamResponse(request());
      const first = iterator.next();
      const write = await fixture.started;
      expect((await first).value).toMatchObject({ type: 'cli_commands' });
      expect(fixture.turnExitCode()).toBe(0);
      expect(write.stdin.writableFinished).toBe(false);
      // The caller stays paused after the real non-content event. This
      // observes normal exit and EOF, then the explicit owned stderr teardown
      // from the unchanged real idle clock, not just the earlier exitCode.
      await fixture.waitForNormalExitThenStderrTeardown();
      expect(write.stdin.writableFinished).toBe(false);
      const finished = new Promise<void>((resolve) => write.stdin.once('finish', () => resolve()));
      write.settle();
      await finished;
      expect(write.stdin.writableFinished).toBe(true);
      const remaining = await collect(iterator);
      expect(remaining.map((event) => event.type)).toEqual(['error']);
      expect(remaining[0]?.error).toContain('private input did not finish');
      expect(await fixture.waitForTurnExit()).toBe(0);
    } finally {
      if (saved === undefined) delete process.env.KORY_TEST_CLAUDE_IDLE_MS;
      else process.env.KORY_TEST_CLAUDE_IDLE_MS = saved;
    }
  });

  test('returning early from the actual generator stops only its owned child and contains a late write error', async () => {
    const fixture = controlledPrivateInputReplay([
      {
        t: 0,
        stream: 'stdout',
        data:
          JSON.stringify({
            type: 'assistant',
            message: { content: [{ type: 'text', text: 'Synthetic partial turn.' }] },
          }) + '\n',
      },
      { t: 1, stream: 'stdin-expect', match: PROMPT },
    ]);
    const provider = new ClaudeCodeProvider(
      { name: 'claude' } as ProviderConfig,
      fixture.spawnChild as never,
    );
    const iterator = provider.streamResponse(request());
    const first = iterator.next();
    const write = await fixture.started;
    expect((await first).value).toMatchObject({
      type: 'content_delta',
      content: 'Synthetic partial turn.',
    });
    expect(fixture.turnKilled()).toBe(false);
    expect((await iterator.return(undefined)).done).toBe(true);
    expect(await fixture.waitForTurnExit()).toBeNull();
    expect(fixture.turnKilled()).toBe(true);
    const closed = waitForInputClose(write.stdin);
    write.settle(syntheticPipeError());
    await closed;
  });
});
