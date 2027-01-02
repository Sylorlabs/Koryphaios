import { afterEach, expect, test } from 'bun:test';
import { GoogleProvider } from '../google';
import { googleToolExchange } from '../google-tools';
import {
  projectMessagesForProvider,
  toolContinuation,
  type ProviderEvent,
  type StreamRequest,
} from '../types';

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});
const request: StreamRequest = {
  sessionId: 'one',
  model: 'gemini-test',
  systemPrompt: 'Fixture',
  messages: [{ role: 'user', content: 'Inspect a file' }],
  tools: [
    {
      name: 'read_file',
      description: 'Read a file',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  ],
};
async function collect(provider: GoogleProvider, request: StreamRequest) {
  const events: ProviderEvent[] = [];
  for await (const event of provider.streamResponse(request)) events.push(event);
  return events;
}
function mockSdk(parts: Record<string, unknown>[], finishReason = 'STOP') {
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = (async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    const result = {
      candidates: [
        {
          content: { role: 'model', parts: bodies.length === 1 ? parts : [{ text: 'Done.' }] },
          finishReason,
        },
      ],
    };
    return new Response('data: ' + JSON.stringify(result) + '\r\n\r\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  }) as typeof fetch;
  return bodies;
}

test.each(['google', 'vertexai', 'aistudio', 'custom:gemini'])(
  '%s declares, runs and returns parallel calls and preserves original signatures',
  async (name) => {
    const provider = new GoogleProvider({
      name,
      custom: name.startsWith('custom:'),
      disabled: false,
      apiKey: 'test-only',
      baseUrl: 'https://gemini-fixture.test',
    });
    provider.listModels = () => [];
    const calls = [
      {
        functionCall: { name: 'read_file', args: { path: 'a.ts' }, id: 'one' },
        thoughtSignature: 'U0lHTkVE',
      },
      { functionCall: { name: 'read_file', args: { path: 'b.ts' } } },
    ];
    const bodies = mockSdk(calls);
    const events = await collect(provider, request);
    expect(events.map((e) => e.type)).toEqual([
      'tool_use_start',
      'tool_use_delta',
      'tool_use_stop',
      'tool_use_start',
      'tool_use_delta',
      'tool_use_stop',
      'complete',
    ]);
    expect(events.at(-1)?.finishReason).toBe('tool_use');
    expect(bodies[0].tools).toEqual([
      {
        functionDeclarations: [
          {
            name: 'read_file',
            description: 'Read a file',
            parametersJsonSchema: request.tools![0].inputSchema,
          },
        ],
      },
    ]);
    const history = calls.map((_, i) => ({
      id: events[3 * i].toolCallId!,
      name: events[3 * i].toolName!,
      input: JSON.parse(events[3 * i + 1].toolInput!),
      [toolContinuation]: events[3 * i + 2][toolContinuation],
    }));
    expect(history[0].id).toBe('one');
    expect(history[1].id).toBeTruthy();
    expect(JSON.stringify(history)).not.toContain('U0lHTkVE');
    const messages: StreamRequest['messages'] = [
      ...request.messages,
      { role: 'assistant', content: '', producerProvider: name, tool_calls: history },
      ...history.map(({ id }, i) => ({
        role: 'tool' as const,
        tool_call_id: id,
        content: JSON.stringify({ output: 'result ' + i, isError: i === 1 }),
      })),
    ];
    const next = await collect(provider, {
      ...request,
      messages: projectMessagesForProvider(messages, name),
    });
    expect(next.at(-1)?.finishReason).toBe('end_turn');
    expect(bodies[1].contents).toMatchObject([
      { role: 'user' },
      { role: 'model', parts: calls },
      {
        role: 'user',
        parts: [
          { functionResponse: { id: 'one', name: 'read_file', response: { output: 'result 0' } } },
          { functionResponse: { name: 'read_file', response: { error: 'result 1' } } },
        ],
      },
    ]);
    expect(JSON.stringify(bodies[1])).not.toContain(history[1].id);
    expect(
      projectMessagesForProvider(messages, 'other')[1].tool_calls![0][toolContinuation],
    ).toBeUndefined();
    for (const scope of [{ sessionId: 'other' }, { model: 'different' }, { accountId: 'other' }]) {
      const foreign = googleToolExchange(name, { ...request, ...scope, messages });
      expect(JSON.stringify(foreign.contents)).not.toContain('U0lHTkVE');
    }
    expect(
      JSON.stringify(googleToolExchange('other', { ...request, messages }).contents),
    ).not.toContain('U0lHTkVE');
  },
);

test('out-of-order results and interleaved images keep one ordered Gemini response turn', () => {
  const messages: StreamRequest['messages'] = [
    ...request.messages,
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'a', name: 'read_file', input: { path: 'a' } },
        { id: 'b', name: 'read_file', input: { path: 'b' } },
      ],
    },
    { role: 'tool', tool_call_id: 'b', content: 'second' },
    {
      role: 'user',
      content: [{ type: 'image', imageData: 'aW1hZ2U=', imageMimeType: 'image/png' }],
    },
    { role: 'tool', tool_call_id: 'a', content: 'first' },
  ];
  const { contents } = googleToolExchange('google', { ...request, messages });
  expect(contents.slice(2)).toEqual([
    {
      role: 'user',
      parts: [
        { functionResponse: { name: 'read_file', id: 'a', response: { output: 'first' } } },
        { functionResponse: { name: 'read_file', id: 'b', response: { output: 'second' } } },
      ],
    },
    { role: 'user', parts: [{ inlineData: { data: 'aW1hZ2U=', mimeType: 'image/png' } }] },
  ]);
  expect(() =>
    googleToolExchange('google', { ...request, messages: messages.slice(0, -1) }),
  ).toThrow('Missing Gemini tool result');
});
test('aborted, incomplete, unoffered and truncated calls cannot trigger a tool', async () => {
  const provider = new GoogleProvider({ name: 'google', apiKey: 'test-only', disabled: false });
  provider.listModels = () => [];
  const abort = new AbortController();
  abort.abort();
  const bodies = mockSdk([]);
  await expect(collect(provider, { ...request, signal: abort.signal })).rejects.toThrow();
  expect(bodies).toHaveLength(0);
  for (const [fn, reason] of [
    [{ name: 'read_file', willContinue: true }, 'STOP'],
    [{ name: 'bash' }, 'STOP'],
    [{ name: 'read_file', id: ' repeated ' }, 'STOP'],
    [{ name: 'read_file', id: 'repeated' }, 'STOP'],
    [{ name: 'read_file' }, 'MAX_TOKENS'],
  ] as const) {
    mockSdk(
      [{ functionCall: { name: 'read_file', id: 'repeated' } }, { functionCall: fn }],
      reason,
    );
    const events = await collect(provider, request);
    expect(events.map((event) => event.type)).toEqual(['error']);
  }
});
