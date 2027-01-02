import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  reduceTurnEvents,
  turnEventFromWSMessage,
  type TranscriptPart,
  type WSMessage,
  type KoryphaiosConfig,
} from '@koryphaios/shared';
import { wsBroker } from '../../pubsub';
import { initDb } from '../../db';
import type { ProviderRegistry } from '../../providers';
import type { Provider, ProviderEvent, StreamRequest } from '../../providers/types';
import { SessionRunCoordinator } from '../../runs/session-run-coordinator';
import { SessionRunStore } from '../../runs/session-run-store';
import { MessageStore } from '../../stores/message-store';
import { SessionStore } from '../../stores/session-store';
import { ToolRegistry } from '../../tools';
import { FetchContextTool } from '../../tools/context';
import type { ToolContext } from '../../tools/registry';
import { KoryManager } from '../manager';

beforeAll(async () => {
  await initDb();
});

const MANAGER_AGENT = 'kory-manager';
const fixtures: Array<{ manager: KoryManager; root: string }> = [];
afterEach(async () => {
  for (const { manager, root } of fixtures.splice(0)) {
    await manager.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A real manager with a scripted provider. Nothing in the emit path is stubbed:
 * events go through EventEmitterService, the recorder and wsBroker.publish.
 */
async function fixture(
  rounds: Array<ProviderEvent[] | AsyncIterable<ProviderEvent>>,
  seed?: (args: { messages: MessageStore; sessionId: string }) => Promise<void>,
  overrides: {
    criticMode?: 'off' | 'auto' | 'always';
    providerSwitches?: boolean;
    toolOutput?: string;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'turn-parity-'));
  const sessions = new SessionStore();
  const messages = new MessageStore();
  const session = await sessions.create('local-user', 'Turn parity', undefined, root);
  await sessions.update(session.id, {
    agentOverrides: {
      criticMode: overrides.criticMode ?? 'off',
      agentExecutionMode: 'single',
    },
  });
  if (seed) await seed({ messages, sessionId: session.id });
  const requests: StreamRequest[] = [];
  const provider = { name: 'openai', config: {} } as Provider;
  const routes = new Map([['openai', provider]]);
  if (overrides.providerSwitches) {
    for (const name of ['anthropic', 'claude', 'opencode']) {
      routes.set(name, { name, config: {} } as Provider);
    }
  }
  const providers = {
    resolveProvider: async (_model: string, name?: string) => routes.get(name ?? 'openai'),
    getAvailable: () => [...routes.values()],
    getStatus: () => [],
    getConfigs: () => ({}),
    get: () => undefined,
    isQuotaError: () => false,
    executeWithRetry: async function* (request: StreamRequest): AsyncGenerator<ProviderEvent> {
      const { signal: _signal, onSteeringReady: _onSteeringReady, ...data } = request;
      requests.push(structuredClone(data));
      yield* rounds.shift() ?? [];
    },
  } as unknown as ProviderRegistry;
  const tools = new ToolRegistry();
  const manager = new KoryManager(
    providers,
    tools,
    root,
    {} as KoryphaiosConfig,
    sessions,
    messages,
    undefined,
    undefined,
    overrides.providerSwitches
      ? new SessionRunCoordinator(new SessionRunStore(), () => undefined)
      : undefined,
  );
  const internal = manager as any;
  manager.resolveActiveRouting = (preferred = 'openai:gpt-4o') => {
    const [provider, model] = preferred.split(':');
    return { model, provider };
  };
  internal.resolveSessionWorkingDirectory = async () => root;
  const toolResult = {
    callId: 'read',
    name: 'read_file',
    output: overrides.toolOutput ?? 'file contents',
    isError: false,
    durationMs: 0,
  };
  internal.executeManagerToolCall = mock(async () => toolResult);
  internal.executeToolCall = mock(async () => toolResult);
  tools.execute = mock(async () => toolResult);
  fixtures.push({ manager, root });
  return { manager, session, messages, requests };
}

async function captureBroker<T>(
  run: (published: readonly WSMessage[]) => Promise<T>,
): Promise<{ result: T; published: WSMessage[] }> {
  const published: WSMessage[] = [];
  const broker = wsBroker as unknown as { publish: (channel: string, message: unknown) => void };
  const original = broker.publish;
  broker.publish = (_channel, message) => {
    published.push(message as WSMessage);
  };
  try {
    return { result: await run(published), published };
  } finally {
    broker.publish = original;
  }
}

const toolRound: ProviderEvent[] = [
  { type: 'thinking_delta', thinking: '  Need\n' },
  { type: 'thinking_delta', thinking: 'a file.\t' },
  { type: 'tool_use_start', toolCallId: 'read', toolName: 'read_file' },
  { type: 'tool_use_delta', toolCallId: 'read', toolInput: '{"path":"a.ts"}' },
  { type: 'tool_use_stop', toolCallId: 'read' },
];
const answerRound: ProviderEvent[] = [
  { type: 'thinking_delta', thinking: '\nHave the evidence.  ' },
  { type: 'content_delta', content: 'The answer.' },
];

async function runDurableTurn(
  f: Awaited<ReturnType<typeof fixture>>,
  userMessage: string,
  preferredModel: string,
) {
  const submission = await f.manager.startSessionTurn({
    sessionId: f.session.id,
    source: 'user',
    sourceCommandId: crypto.randomUUID(),
    userMessage,
    preferredModel,
    interactionMode: 'act',
  });
  if (!submission.accepted) throw new Error('Turn was not admitted');
  return submission.completion;
}

test('API and CLI switches preserve conversation and recorded actions through the durable turn path', async () => {
  const apiResult = `${'api details '.repeat(1_700)}last API result byte`;
  const cliResult = `${'cli details '.repeat(1_700)}last CLI result byte`;
  const routeSequence = [
    'openai:gpt-4o',
    'claude:sonnet',
    'opencode:test',
    'anthropic:sonnet',
    'openai:gpt-4o',
  ];
  const f = await fixture(
    [
      toolRound,
      answerRound,
      [
        {
          type: 'tool_executed',
          toolName: 'Read',
          toolInput: '{"file_path":"native.ts"}',
          toolOutput: cliResult,
        },
        { type: 'thinking_delta', thinking: 'private native thinking' },
        { type: 'content_delta', content: 'I read the native file.' },
      ],
      [{ type: 'content_delta', content: 'The second CLI continues.' }],
      [{ type: 'content_delta', content: 'The API continues.' }],
      [{ type: 'content_delta', content: 'Back to the original API.' }],
    ],
    undefined,
    { providerSwitches: true, toolOutput: apiResult },
  );

  for (const [index, preferredModel] of routeSequence.entries()) {
    await runDurableTurn(f, `Switch test prompt ${index}`, preferredModel);
  }

  const expectedAnswers = [
    'The answer.',
    'I read the native file.',
    'The second CLI continues.',
    'The API continues.',
  ];
  expect(f.requests).toHaveLength(6);
  for (const [index, request] of f.requests.slice(2).entries()) {
    const history = request.messages;
    expect(
      history.filter((message) => message.role === 'user').map((message) => message.content),
    ).toEqual(Array.from({ length: index + 2 }, (_, round) => `Switch test prompt ${round}`));
    const earlierAnswers = history.filter((message) => message.role === 'assistant');
    expect(earlierAnswers).toHaveLength(index + 1);
    for (const [round, answer] of earlierAnswers.entries()) {
      expect(answer.content).toContain(expectedAnswers[round]);
      expect(answer.tool_calls).toBeUndefined();
      if (round === 0) expect(answer.content).toContain(apiResult);
      if (round === 1) {
        expect(answer.content).toContain('native.ts');
        expect(answer.content).toContain(cliResult);
        expect(answer.reasoningContent).toBeUndefined();
      }
    }
    expect(history.some((message) => message.role === 'tool')).toBe(false);
  }
  const messages = await f.messages.getContextMessages(f.session.id);
  expect(
    messages.filter((message) => message.role === 'assistant').map((message) => message.provider),
  ).toEqual(routeSequence.map((route) => route.split(':')[0]));
});

test('fetch_context restores every page of a stored result after compaction and rejects other branches', async () => {
  const original = `${'x'.repeat(23_999)}💡${'old tool result\n'.repeat(2_200)}last byte`;
  const f = await fixture([toolRound, answerRound], undefined, {
    providerSwitches: true,
    toolOutput: original,
  });
  await runDurableTurn(f, 'Read the file', 'openai:gpt-4o');
  const history = await f.messages.getContextMessages(f.session.id);
  const user = history.find((message) => message.role === 'user')!;
  const answer = history.find((message) => message.role === 'assistant')!;
  const part = answer.parts?.find((part) => part.kind === 'tool');
  if (part?.kind !== 'tool') throw new Error('Expected a recorded call');

  const tool = new FetchContextTool(f.messages);
  const context = { sessionId: f.session.id } as ToolContext;
  const input = { messageId: answer.id, callId: part.callId };
  const call = { id: 'retrieve-result', name: tool.name, input };
  expect((await tool.run({ ...context, sessionId: 'a-different-chat' }, call)).isError).toBe(true);
  await f.messages.setActiveBoundary(f.session.id, user.id);
  expect((await tool.run(context, call)).isError).toBe(true);
  await f.messages.setActiveBoundary(f.session.id, answer.id);
  await f.messages.commitCompaction({
    id: crypto.randomUUID(),
    sessionId: f.session.id,
    provider: 'openai',
    model: 'gpt-4o',
    automatic: false,
    summary: 'The file was read.',
    sourceMessageCount: 2,
    sourceTokens: 100,
    checkpointTokens: 5,
  });
  let reconstructed = '';
  let offset: number | null = 0;
  for (let page = 0; page < 4 && offset !== null; page++) {
    const result = await tool.run(context, { ...call, input: { ...input, offset } });
    expect(result.isError).toBe(false);
    const separator = result.output.indexOf('\n');
    const header = JSON.parse(result.output.slice(0, separator)) as { nextOffset: number | null };
    if (page === 0) expect(header.nextOffset).toBe(23_999);
    offset = header.nextOffset;
    reconstructed += result.output.slice(separator + 1);
  }
  expect(offset).toBeNull();
  expect(reconstructed).toBe(original);
});

test('a failed CLI turn preserves completed actions for follow-up on an API provider', async () => {
  const f = await fixture(
    [
      [
        {
          type: 'tool_executed',
          toolName: 'Read',
          toolInput: '{"file_path":"before-failure.ts"}',
          toolOutput: 'read before failure',
        },
        { type: 'error', error: 'Provider disconnected' },
      ],
      answerRound,
    ],
    undefined,
    { providerSwitches: true },
  );
  await runDurableTurn(f, 'Read the file', 'claude:sonnet');
  const assistant = (await f.messages.getContextMessages(f.session.id)).find(
    (message) => message.role === 'assistant',
  );
  expect(assistant).toMatchObject({
    content: '',
    parts: [expect.objectContaining({ kind: 'tool', output: 'read before failure' })],
  });

  await runDurableTurn(f, 'Continue from the file', 'openai:gpt-4o');
  expect(f.requests[1].messages.find((message) => message.role === 'assistant')?.content).toContain(
    'read before failure',
  );
});

async function runTurn(f: Awaited<ReturnType<typeof fixture>>, userMessage: string) {
  const admission = await f.manager.reserveSessionTurn(f.session.id, 'user_turn');
  await f.manager.dispatchAdmittedTask(admission!, {
    userMessage,
    preferredModel: 'openai:gpt-4o',
    interactionMode: 'act',
  });
}

describe('manager turn transcript parity', () => {
  test('live events, persisted message id and persisted parts agree for reasoning -> tool -> reasoning -> text', async () => {
    const f = await fixture([toolRound, answerRound]);
    const { published } = await captureBroker(() => runTurn(f, 'Inspect the file'));

    const managerStream = published.filter(
      (m) =>
        m.type.startsWith('stream.') &&
        (m.payload as { agentId?: string }).agentId === MANAGER_AGENT,
    );
    expect(managerStream.length).toBeGreaterThan(0);

    const ids = new Set(managerStream.map((m) => (m.payload as { messageId?: string }).messageId));
    expect(ids.size).toBe(1);
    const [turnId] = [...ids];
    expect(typeof turnId).toBe('string');

    const persisted = (await f.messages.getContextMessages(f.session.id)).find(
      (m) => m.role === 'assistant',
    );
    expect(persisted?.id).toBe(turnId);

    const expected = reduceTurnEvents(
      managerStream
        .map((m) =>
          turnEventFromWSMessage({ type: m.type, payload: m.payload, timestamp: m.timestamp }),
        )
        .filter((e): e is NonNullable<typeof e> => e !== null),
    );
    expect(expected.map((p) => p.kind)).toEqual(['reasoning', 'tool', 'reasoning', 'text']);
    expect(persisted?.parts).toEqual(expected);
    expect(persisted?.content).toBe('The answer.');
    expect(persisted?.reasoningContent).toBe('\nHave the evidence.  ');
  });

  test('narration written before a tool call survives persistence (no vanishing text)', async () => {
    const narratedToolRound: ProviderEvent[] = [
      { type: 'thinking_delta', thinking: 'Plan.' },
      { type: 'content_delta', content: 'Reading a.ts first.' },
      ...toolRound.slice(2),
    ];
    const f = await fixture([narratedToolRound, answerRound]);
    const { published } = await captureBroker(() => runTurn(f, 'Inspect the file'));
    const managerStream = published.filter(
      (m) =>
        m.type.startsWith('stream.') &&
        (m.payload as { agentId?: string }).agentId === MANAGER_AGENT,
    );
    const live = reduceTurnEvents(
      managerStream
        .map((m) =>
          turnEventFromWSMessage({ type: m.type, payload: m.payload, timestamp: m.timestamp }),
        )
        .filter((e): e is NonNullable<typeof e> => e !== null),
    );
    const persisted = (await f.messages.getContextMessages(f.session.id)).find(
      (m) => m.role === 'assistant',
    );
    expect(live.map((p) => p.kind)).toEqual(['reasoning', 'text', 'tool', 'reasoning', 'text']);
    expect(persisted?.parts).toEqual(live);
    expect(persisted?.parts?.find((p) => p.kind === 'text')).toMatchObject({
      text: 'Reading a.ts first.',
    });
  });

  test('a reused provider tool id in two calls of one turn stays two tool parts, live and persisted', async () => {
    // Both rounds call the provider's `read` id. App ids keep the calls apart.
    const secondToolRound: ProviderEvent[] = toolRound.slice(2);
    const f = await fixture([
      toolRound,
      secondToolRound,
      [{ type: 'content_delta', content: 'Done.' }],
    ]);
    const { published } = await captureBroker(() => runTurn(f, 'Inspect twice'));

    const managerStream = published.filter(
      (m) =>
        m.type.startsWith('stream.') &&
        (m.payload as { agentId?: string }).agentId === MANAGER_AGENT,
    );
    const live = reduceTurnEvents(
      managerStream
        .map((m) =>
          turnEventFromWSMessage({ type: m.type, payload: m.payload, timestamp: m.timestamp }),
        )
        .filter((e): e is NonNullable<typeof e> => e !== null),
    );
    const persisted = (await f.messages.getContextMessages(f.session.id)).find(
      (m) => m.role === 'assistant',
    );

    expect(live.map((p) => p.kind)).toEqual(['reasoning', 'tool', 'tool', 'text']);
    const tools = live.filter(
      (p): p is Extract<TranscriptPart, { kind: 'tool' }> => p.kind === 'tool',
    );
    expect(tools[0].callId).not.toBe(tools[1].callId);
    expect(tools[0].callId).not.toBe('read');
    expect(tools.map((t) => t.output)).toEqual(['file contents', 'file contents']);
    expect(persisted?.parts).toEqual(live);

    // Every stamped tool event names an app id, never the provider id.
    const toolEvents = managerStream.filter((m) => m.type.startsWith('stream.tool_'));
    for (const event of toolEvents) {
      const payload = event.payload as {
        toolCall?: { id: string };
        toolResult?: { callId: string };
      };
      expect(payload.toolCall?.id ?? payload.toolResult?.callId).toMatch(/^tc_/);
    }

    // Provider history still uses the native id on both assistant tool calls and their results.
    const history = f.requests[2].messages;
    const sentCallIds = history.flatMap((m) =>
      ((m as { tool_calls?: Array<{ id: string }> }).tool_calls ?? []).map((c) => c.id),
    );
    expect(sentCallIds).toEqual(['read', 'read']);
    expect(
      history
        .filter((m) => m.role === 'tool')
        .map((m) => (m as { tool_call_id?: string }).tool_call_id),
    ).toEqual(['read', 'read']);
  });

  test('text streams live token-by-token in Critic Auto', async () => {
    const f = await fixture(
      [
        [
          { type: 'content_delta', content: 'Hel' },
          { type: 'content_delta', content: 'lo ' },
          { type: 'content_delta', content: 'world.' },
        ],
      ],
      undefined,
      { criticMode: 'auto' },
    );
    const { published } = await captureBroker(() => runTurn(f, 'Say hello'));
    const deltas = published.filter(
      (m) =>
        m.type === 'stream.delta' && (m.payload as { agentId?: string }).agentId === MANAGER_AGENT,
    );
    expect(deltas.map((m) => (m.payload as { content?: string }).content)).toEqual([
      'Hel',
      'lo ',
      'world.',
    ]);
    expect(
      published.some(
        (m) =>
          m.type === 'stream.clear_content' &&
          (m.payload as { agentId?: string }).agentId === MANAGER_AGENT,
      ),
    ).toBe(false);

    const persisted = (await f.messages.getContextMessages(f.session.id)).find(
      (m) => m.role === 'assistant',
    );
    expect(persisted?.content).toBe('Hello world.');
    const managerStream = published.filter(
      (m) =>
        m.type.startsWith('stream.') &&
        (m.payload as { agentId?: string }).agentId === MANAGER_AGENT,
    );
    const live = reduceTurnEvents(
      managerStream
        .map((m) =>
          turnEventFromWSMessage({ type: m.type, payload: m.payload, timestamp: m.timestamp }),
        )
        .filter((e): e is NonNullable<typeof e> => e !== null),
    );
    expect(persisted?.parts).toEqual(live);
  });

  for (const route of ['openai:gpt-4o', 'claude:sonnet']) {
    test(`${route} publishes each text chunk before the provider and Always Critic finish`, async () => {
      const firstRead = Promise.withResolvers<void>();
      const nextChunk = Promise.withResolvers<void>();
      const secondRead = Promise.withResolvers<void>();
      const finishProvider = Promise.withResolvers<void>();
      const reviewStarted = Promise.withResolvers<void>();
      const finishReview = Promise.withResolvers<void>();
      const round = (async function* (): AsyncGenerator<ProviderEvent> {
        yield { type: 'content_delta', content: 'Checking the request. ' };
        firstRead.resolve();
        await nextChunk.promise;
        yield { type: 'content_delta', content: 'The check passed.' };
        secondRead.resolve();
        await finishProvider.promise;
      })();
      const f = await fixture([round], undefined, { criticMode: 'always', providerSwitches: true });
      const internal = f.manager as any;
      internal.runCriticGate = mock(async () => {
        reviewStarted.resolve();
        await finishReview.promise;
        return { passed: true };
      });
      const { published } = await captureBroker(async (events) => {
        const chunks = () =>
          events
            .filter((event) => event.type === 'stream.delta')
            .map((event) => (event.payload as { content: string }).content);
        const running = runDurableTurn(f, 'Review the request', route);
        try {
          await firstRead.promise;
          expect(chunks()).toEqual(['Checking the request. ']);
          nextChunk.resolve();
          await secondRead.promise;
          expect(chunks()).toEqual(['Checking the request. ', 'The check passed.']);
          finishProvider.resolve();
          await reviewStarted.promise;
          const history = await f.messages.getContextMessages(f.session.id);
          expect(history.some((message) => message.role === 'assistant')).toBe(false);
        } finally {
          nextChunk.resolve();
          finishProvider.resolve();
          finishReview.resolve();
          await running;
        }
      });
      expect(published.filter((event) => event.type === 'stream.delta')).toHaveLength(2);
      const history = await f.messages.getContextMessages(f.session.id);
      expect(history.find((message) => message.role === 'assistant')?.content).toBe(
        'Checking the request. The check passed.',
      );
    });
  }

  test('a CLI harness turn streams its narration live and is not re-emitted at the end', async () => {
    const cliTurn: ProviderEvent[] = [
      { type: 'thinking_delta', thinking: 'Plan.' },
      { type: 'content_delta', content: 'Reading a.ts first.' },
      {
        type: 'tool_executed',
        toolCallId: 'call-1',
        toolName: 'read_file',
        toolInput: '{"path":"a.ts"}',
        toolOutput: 'file contents',
      },
      { type: 'content_delta', content: 'It returns 43.' },
    ];
    const f = await fixture([cliTurn]);
    const { published } = await captureBroker(() => runTurn(f, 'Read and answer'));
    const managerStream = published.filter(
      (m) =>
        m.type.startsWith('stream.') &&
        (m.payload as { agentId?: string }).agentId === MANAGER_AGENT,
    );
    const deltas = managerStream
      .filter((m) => m.type === 'stream.delta')
      .map((m) => (m.payload as { content?: string }).content);
    expect(deltas).toEqual(['Reading a.ts first.', 'It returns 43.']);
    expect(managerStream.some((m) => m.type === 'stream.clear_content')).toBe(false);

    const live = reduceTurnEvents(
      managerStream
        .map((m) =>
          turnEventFromWSMessage({ type: m.type, payload: m.payload, timestamp: m.timestamp }),
        )
        .filter((e): e is NonNullable<typeof e> => e !== null),
    );
    const persisted = (await f.messages.getContextMessages(f.session.id)).find(
      (m) => m.role === 'assistant',
    );
    expect(persisted?.content).toBe('Reading a.ts first.It returns 43.');
    expect(persisted?.parts).toEqual(live);
    expect(live.map((p) => p.kind)).toEqual(['reasoning', 'text', 'tool', 'text']);
    expect(live.filter((p) => p.kind === 'text').map((p) => (p as { text: string }).text)).toEqual([
      'Reading a.ts first.',
      'It returns 43.',
    ]);
  });

  test('critic warning appends to the live draft without re-emitting text or tools', async () => {
    const narratedToolRound: ProviderEvent[] = [
      { type: 'thinking_delta', thinking: 'Plan.' },
      { type: 'content_delta', content: 'Reading a.ts first.' },
      ...toolRound.slice(2),
    ];
    const f = await fixture([narratedToolRound, answerRound], undefined, { criticMode: 'always' });
    const internal = f.manager as any;
    internal.runCriticGate = mock(async () => ({
      passed: false,
      criticUnavailable: true,
      feedback: 'critic offline',
    }));
    const { published } = await captureBroker(() => runTurn(f, 'Inspect the file'));
    const managerStream = published.filter(
      (m) =>
        m.type.startsWith('stream.') &&
        (m.payload as { agentId?: string }).agentId === MANAGER_AGENT,
    );
    const live = reduceTurnEvents(
      managerStream
        .map((m) =>
          turnEventFromWSMessage({ type: m.type, payload: m.payload, timestamp: m.timestamp }),
        )
        .filter((e): e is NonNullable<typeof e> => e !== null),
    );
    const persisted = (await f.messages.getContextMessages(f.session.id)).find(
      (m) => m.role === 'assistant',
    );
    expect(persisted?.content).toBe(
      'The answer.\n\nUNVERIFIED: Critic could not run:\ncritic offline',
    );
    expect(persisted?.parts).toEqual(live);
    expect(
      managerStream
        .filter(({ type }) => type === 'stream.delta')
        .map(({ payload }) => (payload as { content: string }).content),
    ).toEqual([
      'Reading a.ts first.',
      'The answer.',
      '\n\nUNVERIFIED: Critic could not run:\ncritic offline',
    ]);
    expect(live.map((p) => p.kind)).toEqual(['reasoning', 'text', 'tool', 'reasoning', 'text']);
    expect(live[1]).toMatchObject({ text: 'Reading a.ts first.' });
    expect(live[4]).toMatchObject({
      text: 'The answer.\n\nUNVERIFIED: Critic could not run:\ncritic offline',
    });
  });

  test('critic repair starts a new live draft and persists the approved text only', async () => {
    const f = await fixture(
      [
        [
          { type: 'content_delta', content: 'First draft.' },
          { type: 'usage_update', thinkingTokens: 8 },
        ],
        [
          { type: 'content_delta', content: 'Corrected ' },
          { type: 'content_delta', content: 'answer.' },
        ],
      ],
      undefined,
      { criticMode: 'always' },
    );
    const internal = f.manager as any;
    internal.runCriticGate = mock(async () => ({ passed: true })).mockImplementationOnce(
      async () => ({ passed: false, feedback: 'Correct the result.' }),
    );
    const { published } = await captureBroker(() => runTurn(f, 'Inspect the result'));
    const visible = published.filter(
      ({ type }) => type === 'stream.delta' || type === 'stream.clear_content',
    );
    expect(
      visible.map(({ type, payload }) =>
        type === 'stream.clear_content' ? 'clear' : (payload as { content: string }).content,
      ),
    ).toEqual(['First draft.', 'clear', 'Corrected ', 'answer.']);
    const assistant = (await f.messages.getContextMessages(f.session.id)).find(
      (message) => message.role === 'assistant',
    );
    expect(assistant?.content).toBe('Corrected answer.');
    expect(assistant?.parts?.filter((part) => part.kind === 'text')).toEqual([
      expect.objectContaining({ text: 'Corrected answer.' }),
    ]);
  });

  test('a stored message with parts sends the same provider messages as one without', async () => {
    const nonce = `${Date.now()}-${Math.random()}`;
    const legacyTurn = {
      role: 'assistant' as const,
      content: 'Earlier answer',
      reasoningContent: 'Earlier why',
      createdAt: 2,
    };
    const withoutParts = await fixture(
      [[{ type: 'content_delta', content: 'Next.' }]],
      async ({ messages, sessionId }) => {
        await messages.add(sessionId, {
          id: `q0-a-${nonce}`,
          sessionId,
          role: 'user',
          content: 'Earlier question',
          createdAt: 1,
        });
        await messages.add(sessionId, { ...legacyTurn, id: `prev-a-${nonce}`, sessionId });
      },
    );
    const withParts = await fixture(
      [[{ type: 'content_delta', content: 'Next.' }]],
      async ({ messages, sessionId }) => {
        await messages.add(sessionId, {
          id: `q0-b-${nonce}`,
          sessionId,
          role: 'user',
          content: 'Earlier question',
          createdAt: 1,
        });
        await messages.add(sessionId, {
          ...legacyTurn,
          id: `prev-b-${nonce}`,
          sessionId,
          parts: [
            { kind: 'reasoning', text: 'Earlier why', startedAt: 2, endedAt: 2 },
            {
              kind: 'tool',
              callId: 'x',
              name: 'read_file',
              input: {},
              startedAt: 2,
              output: 'o',
              endedAt: 2,
            },
            { kind: 'text', text: 'Earlier answer', startedAt: 2 },
          ] satisfies TranscriptPart[],
        });
      },
    );
    await runTurn(withoutParts, 'Follow up');
    await runTurn(withParts, 'Follow up');
    expect(withParts.requests[0].messages).toEqual(withoutParts.requests[0].messages);
    expect(withParts.requests[0].messages.find((m) => m.role === 'assistant')).toMatchObject({
      content: 'Earlier answer',
      reasoningContent: 'Earlier why',
    });
  });
});
