import { describe, expect, test } from 'bun:test';
import {
  contextMovedSinceNativeTurn,
  isContextCheckpointMessage,
  lastAssistantFromOtherProvider,
  projectMessagesForProvider,
} from '../types';
import type { ProviderMessage } from '../types';
import { formatDeepAiPrompt } from '../deepai-code';
import { buildFreebuffPtyTurn } from '../freebuff-cli';
import { buildAcpPrompt } from '../acp/provider';

type InternalMessage = ProviderMessage & {
  tool_calls?: Array<{ id: string; name: string; input: Record<string, unknown> }>;
};

function toProviderMessages(messages: InternalMessage[], target?: string) {
  return projectMessagesForProvider(messages, target);
}

const assistant = (extra: Partial<InternalMessage>): InternalMessage => ({
  role: 'assistant',
  content: 'answer',
  ...extra,
});

describe('cross-provider reasoning strip (toProviderMessages)', () => {
  test('drops reasoning from a different producer, keeps same-provider reasoning', () => {
    const messages: InternalMessage[] = [
      assistant({ producerProvider: 'anthropic', reasoningContent: 'claude thought' }),
      assistant({ producerProvider: 'openai', reasoningContent: 'gpt thought' }),
      { role: 'user', content: 'hi' },
    ];
    const forOpenAi = toProviderMessages(messages, 'openai');
    expect(forOpenAi[0].reasoningContent).toBeUndefined();
    expect(forOpenAi[1].reasoningContent).toBe('gpt thought');
    const forClaude = toProviderMessages(messages, 'anthropic');
    expect(forClaude[0].reasoningContent).toBe('claude thought');
    expect(forClaude[1].reasoningContent).toBeUndefined();
  });

  test('keeps reasoning when provenance is unknown (legacy same-provider replay)', () => {
    const messages: InternalMessage[] = [assistant({ reasoningContent: 'thought' })];
    expect(toProviderMessages(messages, 'openai')[0].reasoningContent).toBe('thought');
    expect(toProviderMessages(messages)[0].reasoningContent).toBe('thought');
  });

  test('carries producerProvider through without leaking it as content', () => {
    const messages: InternalMessage[] = [assistant({ producerProvider: 'openai' })];
    expect(toProviderMessages(messages, 'openai')[0].producerProvider).toBe('openai');
  });
});

describe('orphaned tool results', () => {
  test('drops a tool result whose call was compacted away, keeps linked pairs', () => {
    const messages: InternalMessage[] = [
      assistant({
        producerProvider: 'openai',
        tool_calls: [{ id: 'read', name: 'read_file', input: {} }],
      }),
      { role: 'tool', content: 'file contents', tool_call_id: 'read' },
      { role: 'tool', content: 'orphaned output', tool_call_id: 'gone' },
      { role: 'user', content: 'continue' },
    ];
    const out = toProviderMessages(messages, 'claude');
    expect(out.map((m) => m.role)).toEqual(['assistant', 'tool', 'user']);
    expect((out[1] as ProviderMessage).tool_call_id).toBe('read');
  });

  test('keeps block-form tool results linked via tool_use blocks', () => {
    const messages: InternalMessage[] = [
      {
        role: 'assistant',
        content: [{ type: 'tool_use', toolCallId: 'b1', toolName: 'bash', toolInput: {} }],
      },
      {
        role: 'tool',
        content: [{ type: 'tool_result', toolCallId: 'b1', toolOutput: 'ok' }],
      },
    ];
    expect(toProviderMessages(messages, 'codex')).toHaveLength(2);
  });
});

describe('lastAssistantFromOtherProvider', () => {
  const pm = (extra: Partial<ProviderMessage>): ProviderMessage => ({
    role: 'assistant',
    content: 'a',
    ...extra,
  });

  test('true only when the latest assistant row names another provider', () => {
    expect(
      lastAssistantFromOtherProvider([pm({ producerProvider: 'openai' })], 'antigravity'),
    ).toBe(true);
    expect(
      lastAssistantFromOtherProvider([pm({ producerProvider: 'antigravity' })], 'antigravity'),
    ).toBe(false);
    expect(
      lastAssistantFromOtherProvider(
        [pm({ producerProvider: 'openai' }), pm({ producerProvider: 'antigravity' })],
        'antigravity',
      ),
    ).toBe(false);
    expect(lastAssistantFromOtherProvider([pm({})], 'antigravity')).toBe(false);
    expect(lastAssistantFromOtherProvider([{ role: 'user', content: 'x' }], 'antigravity')).toBe(
      false,
    );
    expect(lastAssistantFromOtherProvider([], 'antigravity')).toBe(false);
  });
});

// Universal switch sequences: deepai-code -> freebuff -> workbuddy-desktop ->
// API provider -> compact -> switch again, in any order.
describe('contextMovedSinceNativeTurn (compaction-aware handoff)', () => {
  const checkpoint = (extra: Partial<ProviderMessage> = {}): ProviderMessage => ({
    role: 'user',
    content: '[KORY_CONTEXT_PROJECTION v1]\nAuthoritative compacted context:\nsummary',
    ...extra,
  });

  test('detects compaction with no later assistant row (compact -> switch)', () => {
    const messages: ProviderMessage[] = [
      { role: 'assistant', content: 'a', producerProvider: 'workbuddy-desktop' },
      checkpoint({ producerProvider: 'openai' }),
      { role: 'user', content: 'continue' },
    ];
    // lastAssistantFromOtherProvider misses this shape (newest assistant is workbuddy's own);
    // the resumable adapter must still replay full history instead of resuming.
    expect(lastAssistantFromOtherProvider(messages, 'workbuddy-desktop')).toBe(false);
    expect(contextMovedSinceNativeTurn(messages, 'workbuddy-desktop')).toBe(true);
    expect(contextMovedSinceNativeTurn(messages, 'openai')).toBe(true);
  });

  test('same-provider assistant with no checkpoint does not move context', () => {
    const messages: ProviderMessage[] = [
      { role: 'assistant', content: 'a', producerProvider: 'antigravity' },
      { role: 'user', content: 'next' },
    ];
    expect(contextMovedSinceNativeTurn(messages, 'antigravity')).toBe(false);
  });

  test('keeps an unanswered user turn when switching back to a warm CLI', () => {
    const messages: ProviderMessage[] = [
      { role: 'assistant', content: 'cached answer', producerProvider: 'antigravity' },
      { role: 'user', content: 'a request sent to a provider that failed' },
      { role: 'user', content: 'retry on the original CLI' },
    ];
    expect(contextMovedSinceNativeTurn(messages, 'antigravity')).toBe(true);
  });

  test('a projected prefix survives the native prompt serializer and invalidates a previously warm thread', () => {
    const messages: ProviderMessage[] = [
      checkpoint({
        role: 'system',
        content: '[KORY_CONTEXT_PROJECTION v1]\nPrior plan: verify a.ts.',
      }),
      {
        role: 'assistant',
        content: 'I will check the file.',
        producerProvider: 'workbuddy-desktop',
      },
      { role: 'user', content: 'Continue from there.' },
    ];
    const projected = projectMessagesForProvider(messages, 'workbuddy-desktop');
    expect(projected[0].role).toBe('user');
    expect(buildAcpPrompt('native system prompt', projected, false)).toContain(
      'Prior plan: verify a.ts.',
    );
    expect(contextMovedSinceNativeTurn(projected, 'workbuddy-desktop')).toBe(true);
  });

  test('foreign assistant before own checkpoint still moves context', () => {
    const messages: ProviderMessage[] = [
      { role: 'assistant', content: 'foreign', producerProvider: 'deepai-code' },
      checkpoint({ producerProvider: 'freebuff' }),
      { role: 'user', content: 'next' },
    ];
    expect(contextMovedSinceNativeTurn(messages, 'freebuff')).toBe(true);
  });

  test('isContextCheckpointMessage recognizes compaction + projection markers', () => {
    expect(isContextCheckpointMessage(checkpoint())).toBe(true);
    expect(
      isContextCheckpointMessage({ role: 'user', content: '[KORY_COMPACTION]\nsummary' }),
    ).toBe(true);
    expect(
      isContextCheckpointMessage({
        role: 'user',
        content: 'Authoritative compacted context:\nsummary',
      }),
    ).toBe(true);
    expect(isContextCheckpointMessage({ role: 'user', content: 'hello' })).toBe(false);
  });
});

describe('full-history replay on provider switch (prompt serializers)', () => {
  const history: ProviderMessage[] = [
    { role: 'user', content: 'U1 deepai turn' },
    { role: 'assistant', content: 'A1 from deepai-code', producerProvider: 'deepai-code' },
    { role: 'user', content: 'U2 freebuff turn' },
    { role: 'assistant', content: 'A2 from freebuff', producerProvider: 'freebuff' },
    {
      role: 'user',
      content: '[KORY_CONTEXT_PROJECTION v1]\nAuthoritative compacted context:\nA1+A2 summary',
      producerProvider: 'workbuddy-desktop',
    },
    { role: 'user', content: 'U3 latest ask' },
  ];

  test('deepai-code serializer replays full multi-turn history (read-only audit)', () => {
    const prompt = formatDeepAiPrompt({
      model: 'x',
      systemPrompt: 'sys',
      messages: history,
    });
    for (const marker of [
      'U1 deepai turn',
      'A1 from deepai-code',
      'U2 freebuff turn',
      'U3 latest ask',
    ]) {
      expect(prompt).toContain(marker);
    }
  });

  test('freebuff PTY turn replays full history incl. compaction checkpoint', () => {
    const { prompt } = buildFreebuffPtyTurn('sys', history, 200_000);
    for (const marker of [
      'U1 deepai turn',
      'A1 from deepai-code',
      'U2 freebuff turn',
      'U3 latest ask',
    ]) {
      expect(prompt).toContain(marker);
    }
    expect(prompt).toContain('A1+A2 summary');
  });

  test('projectMessagesForProvider strips orphaned block-form tool_results', () => {
    const messages: ProviderMessage[] = [
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', toolCallId: 'kept', toolName: 'read', toolInput: {} },
          { type: 'text', text: 'working' },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', toolCallId: 'kept', toolOutput: 'ok' },
          { type: 'tool_result', toolCallId: 'gone-after-compaction', toolOutput: 'stale' },
          { type: 'text', text: 'continue' },
        ],
      },
    ];
    const out = projectMessagesForProvider(messages, 'openai');
    const blocks = out[1]!.content as Array<{ type: string; toolCallId?: string }>;
    expect(blocks.map((b) => b.toolCallId ?? b.type)).toEqual(['kept', 'text']);
  });
});
