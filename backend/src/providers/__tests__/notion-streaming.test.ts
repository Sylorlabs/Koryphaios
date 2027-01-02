import { expect, test } from 'bun:test';
import { NotionProvider } from '../notion';
import { StreamingTextToolReply } from '../text-tool-protocol';
import type { ProviderToolDef } from '../types';

const tools: ProviderToolDef[] = [
  { name: 'read_note', description: 'Read one note', inputSchema: { type: 'object' } },
];

test('Notion forwards narration while a tool-enabled SSE turn is still open', async () => {
  const provider = new NotionProvider({ name: 'notion', apiKey: 'fixture-token' });
  const originalFetch = globalThis.fetch;
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const source = new ReadableStream<Uint8Array>({
    start(stream) {
      controller = stream;
    },
  });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    controller.close();
  };
  const send = (payload: Record<string, unknown>) =>
    controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
  globalThis.fetch = (async () =>
    new Response(source, { headers: { 'content-type': 'text/event-stream' } })) as typeof fetch;
  const stream = provider.streamResponse({
    model: 'fixture-agent',
    systemPrompt: 'Inspect the notes.',
    messages: [{ role: 'user', content: 'Find the project note.' }],
    tools,
  });
  try {
    const first = stream.next();
    send({ type: 'agent.message', delta: 'I’ll check that note first. ' });
    expect(await Promise.race([first, Bun.sleep(250).then(() => 'buffered')])).toMatchObject({
      done: false,
      value: { type: 'content_delta', content: 'I’ll check that note first. ' },
    });

    send({ type: 'agent.message', delta: '<<TOOL_' });
    send({
      type: 'agent.message',
      delta: 'CALL>>{"tool":"read_note","arguments":{"title":"Project"}}<<END_',
    });
    send({ type: 'agent.message', delta: 'TOOL_CALL>>' });
    send({ type: 'session.completed' });
    close();
    const remaining = await Array.fromAsync(stream);
    expect(remaining.map(({ type }) => type)).toEqual([
      'tool_use_start',
      'tool_use_delta',
      'tool_use_stop',
      'complete',
    ]);
    expect(remaining[2]).toMatchObject({ toolName: 'read_note', toolInput: '{"title":"Project"}' });
  } finally {
    close();
    await stream.return(undefined);
    globalThis.fetch = originalFetch;
  }
});

test.each([
  '{"tool":"read_note","arguments":{"title":"Project"}}',
  '```json\n{"tool":"read_note","arguments":{"title":"Project"}}\n```',
])('preserves legacy tool-call framing without showing its arguments', (frame) => {
  const stream = new StreamingTextToolReply(tools);
  expect([...frame].map((character) => stream.append(character)).join('')).toBe('');
  expect(stream.finish()).toEqual({
    text: '',
    call: { name: 'read_note', args: { title: 'Project' } },
  });
});

test('preserves ordinary fenced Markdown and malformed tool-looking text', () => {
  const stream = new StreamingTextToolReply(tools);
  const answer =
    'An example follows:\n```ts\nconst value = 1;\n```\nThen <<TOOL_CALL>>oops<<END_TOOL_CALL>>.';
  const streamed = [...answer].map((character) => stream.append(character)).join('');
  expect(streamed + stream.finish().text).toBe(answer);
});
