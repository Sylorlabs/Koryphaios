import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { ProviderConfig } from '@koryphaios/shared';
import { HydraLabsProvider } from '../hydralabs';
import { __resetModelsDevCacheForTesting } from '../models-dev';
import type { ProviderEvent, StreamRequest } from '../types';

const originalFetch = globalThis.fetch;
let chatRequests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];

function config(): ProviderConfig {
  return {
    name: 'hydralabs',
    apiKey: 'synthetic-hydralabs-key',
    baseUrl: 'https://inference.hydralabs.ai/v1',
    disabled: false,
  } as ProviderConfig;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function sse(chunks: unknown[]): Response {
  return new Response(
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

beforeEach(() => {
  __resetModelsDevCacheForTesting();
  chatRequests = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith('https://models.dev/')) return json({});
    if (url === 'https://inference.hydralabs.ai/v1/models') {
      return json({
        object: 'list',
        data: [
          {
            object: 'model',
            id: 'claude-opus-5-5',
            name: 'Claude Opus 5.5',
            protocols: ['messages', 'chat'],
            response_modes: { chat: ['buffered', 'streaming'] },
            context: 1_000_000,
            maxInputTokens: 922_000,
            maxOutputTokens: 128_000,
            inputModalities: ['text', 'image'],
            outputModalities: ['text'],
            supported_reasoning_efforts: ['low', 'high', 'max'],
            default_reasoning_effort: 'high',
            supports_tools: true,
          },
          {
            object: 'model',
            id: 'deepseek-v4.1-flash',
            display_name: 'DeepSeek V4.1 Flash',
            protocols: ['chat'],
            response_modes: { chat: ['buffered', 'streaming'] },
            context_length: 1_048_576,
            max_input_tokens: 922_000,
            max_output_tokens: 128_000,
            input_modalities: ['text'],
            output_modalities: ['text'],
            reasoning: { efforts: ['low', 'high', 'xhigh'] },
            deprecated: false,
          },
          {
            object: 'model',
            id: 'claude-messages-only',
            protocols: ['messages'],
            response_modes: { messages: ['buffered', 'streaming'] },
            context: 1_000_000,
          },
          {
            object: 'model',
            id: 'gpt-image-2',
            protocols: ['images'],
            outputModalities: ['image'],
          },
          {
            object: 'model',
            id: 'gpt-buffered-only',
            protocols: ['chat'],
            response_modes: { chat: ['buffered'] },
          },
          {
            object: 'model',
            id: 'glm-maintenance',
            protocols: ['chat'],
            availability: 'maintenance',
          },
        ],
      });
    }
    if (url === 'https://inference.hydralabs.ai/v1/chat/completions') {
      const headers = new Headers(init?.headers);
      chatRequests.push({
        url,
        headers,
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return sse([
        { choices: [{ delta: { reasoning_content: 'Check the catalog.' } }] },
        { choices: [{ delta: { content: 'PEAR' }, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 2 } },
      ]);
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

async function stream(provider: HydraLabsProvider, request: Partial<StreamRequest>) {
  const events: ProviderEvent[] = [];
  for await (const event of provider.streamResponse({
    model: 'claude-opus-5-5',
    systemPrompt: 'system',
    messages: [{ role: 'user', content: 'hi' }],
    ...request,
  })) {
    events.push(event);
  }
  return events;
}

describe('HydraLabsProvider catalog', () => {
  it('keeps only streaming chat models and ingests limits, modalities and reasoning metadata', async () => {
    const provider = new HydraLabsProvider(config());
    await provider.refreshModels(true);
    const models = provider.listModels();

    expect(models.map((model) => model.id)).toEqual(['claude-opus-5-5', 'deepseek-v4.1-flash']);
    expect(models[0]).toMatchObject({
      name: 'Claude Opus 5.5',
      contextWindow: 1_000_000,
      contextVerified: true,
      maxOutputTokens: 128_000,
      vision: true,
      supportsAttachments: true,
      outputModalities: ['text'],
      functionCall: true,
      canReason: true,
      reasoningLevels: ['low', 'high', 'max'],
    });
    expect(models[1]).toMatchObject({
      name: 'DeepSeek V4.1 Flash',
      contextWindow: 1_048_576,
      contextVerified: true,
      maxOutputTokens: 128_000,
      vision: false,
      supportsAttachments: false,
      canReason: true,
      reasoningLevels: ['low', 'high', 'xhigh'],
    });
  });

  it('leaves an empty catalog on an unauthorized response', async () => {
    globalThis.fetch = (async () => json({ error: { code: 401, message: 'valid Hydra API key required' } }, 401)) as typeof fetch;
    const provider = new HydraLabsProvider(config());
    await provider.refreshModels(true);
    expect(provider.listModels()).toEqual([]);
  });
});

describe('HydraLabsProvider requests', () => {
  it('sends a fresh Idempotency-Key and maps reasoning aliases to published native levels', async () => {
    const provider = new HydraLabsProvider(config());
    await provider.refreshModels(true);
    await stream(provider, { reasoningLevel: 'medium' });
    await stream(provider, { reasoningLevel: 'low' });

    expect(chatRequests).toHaveLength(2);
    const firstKey = chatRequests[0]!.headers.get('idempotency-key');
    const secondKey = chatRequests[1]!.headers.get('idempotency-key');
    expect(firstKey).toMatch(/^[0-9a-f-]{36}$/i);
    expect(secondKey).toMatch(/^[0-9a-f-]{36}$/i);
    expect(firstKey).not.toBe(secondKey);
    expect(chatRequests[0]!.headers.get('authorization')).toBe('Bearer synthetic-hydralabs-key');
    expect(chatRequests[0]!.body.reasoning_effort).toBe('high');
    expect(chatRequests[1]!.body.reasoning_effort).toBe('low');
  });

  it('streams reasoning_content and replays assistant reasoning in history', async () => {
    const provider = new HydraLabsProvider(config());
    await provider.refreshModels(true);
    const events = await stream(provider, {
      messages: [
        { role: 'user', content: 'look up' },
        {
          role: 'assistant',
          content: '',
          reasoningContent: 'Need a lookup.',
          tool_calls: [{ id: 'call_1', name: 'lookup', input: { q: 'x' } }],
        },
        { role: 'tool', content: '42', tool_call_id: 'call_1' },
        { role: 'user', content: 'again' },
      ],
    });
    expect(events.some((event) => event.type === 'thinking_delta' && event.thinking === 'Check the catalog.')).toBe(true);
    expect(events.some((event) => event.type === 'content_delta' && event.content === 'PEAR')).toBe(true);
    const assistant = (chatRequests[0]!.body.messages as Array<Record<string, unknown>>).find(
      (message) => message.role === 'assistant',
    );
    expect(assistant?.reasoning_content).toBe('Need a lookup.');
  });

  it('does not automatically retry an uncertain 503 inference', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith('https://models.dev/')) return json({});
      if (url.endsWith('/models')) return json({ data: [] });
      return json({ error: { code: 503, message: 'Service unavailable' } }, 503);
    }) as typeof fetch;
    const provider = new HydraLabsProvider(config());
    const events = await stream(provider, {});
    expect(events.some((event) => event.type === 'error')).toBe(true);
  });
});
