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
import { MessageStore } from '../../stores/message-store';
import { SessionStore } from '../../stores/session-store';
import { ToolRegistry } from '../../tools';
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
  rounds: ProviderEvent[][],
  seed?: (args: { messages: MessageStore; sessionId: string }) => Promise<void>,
  overrides: { criticMode?: 'off' | 'auto' | 'always' } = {},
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
  const providers = {
    resolveProvider: async () => provider,
    getAvailable: () => [provider],
    getStatus: () => [],
    getConfigs: () => ({}),
    get: () => undefined,
    isQuotaError: () => false,
    executeWithRetry: async function* (request: StreamRequest): AsyncGenerator<ProviderEvent> {
      requests.push(structuredClone({ ...request, signal: undefined }));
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
  );
  const internal = manager as any;
  manager.resolveActiveRouting = () => ({ model: 'gpt-4o', provider: 'openai' });
  internal.resolveSessionWorkingDirectory = async () => root;
  const toolResult = {
    callId: 'read',
    name: 'read_file',
    output: 'file contents',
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
  run: () => Promise<T>,
): Promise<{ result: T; published: WSMessage[] }> {
  const published: WSMessage[] = [];
  const broker = wsBroker as unknown as { publish: (channel: string, message: unknown) => void };
  const original = broker.publish;
  broker.publish = (_channel, message) => {
    published.push(message as WSMessage);
  };
  try {
    return { result: await run(), published };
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

  test('text streams live token-by-token under the critic gate instead of dumping at the end', async () => {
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

  test('critic withholding replaces only the final draft, keeping prior narration and tools', async () => {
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
    expect(live.map((p) => p.kind)).toEqual(['reasoning', 'text', 'tool', 'reasoning', 'text']);
    expect(live[1]).toMatchObject({ text: 'Reading a.ts first.' });
    expect(live[4]).toMatchObject({
      text: 'The answer.\n\nUNVERIFIED: Critic could not run:\ncritic offline',
    });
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
