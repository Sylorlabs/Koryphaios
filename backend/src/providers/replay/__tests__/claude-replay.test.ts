// Drives the real ClaudeCodeProvider through a recorded (synthetic) stream-json turn.
// Only the child process is replaced. The model-catalog probe and effort probe go
// through the same seam, so no real `claude` binary runs.

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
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
    const turns = spawnChild.calls.filter((call) => call.args.includes('--include-partial-messages'));
    expect(turns).toHaveLength(1);
    expect(turns[0].args[turns[0].args.indexOf('--model') + 1]).toBe('claude-opus-4-1');
  });

  const alternate = { model: 'claude-sonnet-4-5' };
  for (const [name, envelope] of [
    ['init', { type: 'system', subtype: 'init', ...alternate }],
    ['message_start', { type: 'stream_event', event: { type: 'message_start', message: alternate } }],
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
      (_command, args) => args.includes('--include-partial-messages') ? { ...transcript, frames } : null,
      { realtime: true },
    );
    const provider = new ClaudeCodeProvider({ name: 'claude' } as ProviderConfig, spawnChild as never);
    const stream = provider.streamResponse(request());
    const first = await stream.next();
    expect(first.value).toEqual({ type: 'content_delta', content: 'I will check.' });
    expect(spawnChild.calls.find((call) => call.args.includes('--include-partial-messages'))?.child.exitCode).toBeNull();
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
});
