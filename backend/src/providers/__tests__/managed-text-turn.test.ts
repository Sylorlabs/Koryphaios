import { expect, test } from 'bun:test';
import { managedTextTurn } from '../managed-text-turn';
import { usesTextToolProtocol, getProviderHarnessCapabilities } from '../provider-harness';
import type { StreamRequest, ProviderEvent } from '../types';

const request: StreamRequest = {
  model: 'fixture',
  systemPrompt: 'Host rules',
  sessionId: 'chat-id',
  harnessRole: 'worker',
  tools: ['read_file', 'write_file'].map((name) => ({
    name,
    description: 'Fixture',
    inputSchema: { type: 'object' },
  })),
  allowedToolNames: ['read_file'],
  messages: [{ role: 'user', content: 'Inspect' }],
};
const call = '<<TOOL_CALL>>{"tool":"read_file","arguments":{"path":"a"}}<<END_TOOL_CALL>>';
const done: ProviderEvent = { type: 'complete', finishReason: 'end_turn' };
const chunk = (content: string): ProviderEvent => ({ type: 'content_delta', content });
function run(events: ProviderEvent[], changes: Partial<StreamRequest> = {}) {
  return Array.fromAsync(
    managedTextTurn('qoder', { ...request, ...changes }, async function* () {
      yield* events;
    }),
  );
}

test('managed request is restricted to the advertised host tools and released after teardown', async () => {
  let ended = false;
  const stream = managedTextTurn('hermes', request, async function* (turn) {
    expect(turn.systemPrompt).toContain('read_file');
    expect(turn.systemPrompt).not.toContain('write_file');
    expect(turn.systemPrompt).toContain('approval');
    yield { type: 'thinking_delta', thinking: 'inspect' };
    yield { type: 'thinking_stop' };
    for (const char of call) yield chunk(char);
    yield { type: 'usage_update', tokensIn: 12 };
    yield done;
    ended = true;
  });
  const events = [];
  for await (const event of stream) {
    if (event.type.startsWith('tool_use_')) expect(ended).toBe(true);
    events.push(event);
  }
  expect(events.map((e) => e.type)).toEqual([
    'thinking_delta',
    'thinking_stop',
    'usage_update',
    'tool_use_start',
    'tool_use_delta',
    'tool_use_stop',
    'complete',
  ]);
  expect(events[3].toolCallId).toBeTruthy();
  expect(events[5]).toMatchObject({
    toolCallId: events[3].toolCallId,
    toolName: 'read_file',
    toolInput: '{"path":"a"}',
  });
  expect(events.at(-1)?.finishReason).toBe('tool_use');
});

test('quoted, ambiguous, malformed, unavailable and denied requests stay text', async () => {
  for (const text of [
    'Here is an example ' + call,
    '~~~' + call + '~~~',
    call + ' and then',
    call + call,
    call.replace('read_file', 'write_file'),
    call.replace('read_file', 'unknown'),
    call.replace('{"path":"a"}', '[]'),
    call.replace('{"path":"a"}', 'null'),
    call.replace('arguments', 'input'),
    call.slice(0, -2),
    '{"tool":"read_file","arguments":{}}',
  ])
    expect(await run([chunk(text), done])).toEqual([chunk(text), done]);
  const events = [chunk(call), done];
  for (const changes of [
    { sessionId: undefined },
    { harnessRole: undefined },
    { sessionId: 'chat:tool-summary' },
    { sessionId: 'chat:compaction:1' },
    { sessionId: 'chat:web-search:qoder' },
    { allowedToolNames: [] },
  ])
    expect(await run(events, changes)).toEqual(events);
});

test('native activity, aborts, errors, truncation and missing terminal events never request execution', async () => {
  for (const events of [
    [chunk(call)],
    [chunk(call), done, { type: 'error', error: 'exit 1' }],
    [chunk(call), { type: 'complete', finishReason: 'max_tokens' }],
    [{ type: 'tool_executed', toolName: 'read_file' }, chunk(call), done],
  ] satisfies ProviderEvent[][]) {
    expect((await run(events)).some((e) => e.type.startsWith('tool_use_'))).toBe(false);
  }
  expect(await run([chunk(call), done], { signal: AbortSignal.abort() })).toEqual([]);
  for (const changes of [
    { nativeToolsDisabled: true },
    { capabilityProfile: 'research-only' },
  ] as const) {
    expect(await run([chunk(call), done], changes)).toMatchObject([{ type: 'error' }]);
  }
});

test('text-tool clients retain linked results and omit orphaned messages and foreign reasoning', async () => {
  for (const provider of ['qoder', 'hermes', 'deepai-code']) {
    expect(usesTextToolProtocol(provider)).toBe(true);
    expect(getProviderHarnessCapabilities(provider).verificationEligible).toBe(false);
    const messages: StreamRequest['messages'] = [
      {
        role: 'assistant',
        producerProvider: 'other',
        reasoningContent: 'private',
        content: '',
        tool_calls: [{ id: 'id-1', name: 'read_file', input: { path: 'a' } }],
      },
      { role: 'tool', tool_call_id: 'id-1', content: 'actual result' },
      { role: 'tool', tool_call_id: 'id-2', content: 'orphan' },
    ];
    await Array.fromAsync(
      managedTextTurn(provider, { ...request, messages }, async function* (turn) {
        const text = JSON.stringify(turn.messages);
        expect(text).toContain('[Tool Result id-1] actual result');
        expect(text).not.toContain('orphan');
        expect(text).not.toContain('private');
        yield done;
      }),
    );
  }
});
