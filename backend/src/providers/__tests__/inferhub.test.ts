import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { ProviderConfig } from '@koryphaios/shared';
import { InferHubProvider, INFERHUB_BASE_URL } from '../inferhub';
import {
  __resetModelsDevCacheForTesting,
  warmModelsDevCache,
} from '../models-dev';
import type { ProviderEvent, StreamRequest } from '../types';

const originalFetch = globalThis.fetch;
let chatRequests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];

function config(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    name: 'inferhub',
    apiKey: 'ih_synthetic_key',
    disabled: false,
    ...overrides,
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

const MODELS_DEV = {
  openai: {
    models: {
      'reasoner-x': {
        id: 'reasoner-x',
        reasoning: true,
        reasoning_options: [{ type: 'effort', values: ['low', 'high'] }],
        limit: { context: 100_000, output: 8_000 },
        modalities: { input: ['text', 'image'], output: ['text'] },
      },
    },
  },
};

beforeEach(async () => {
  __resetModelsDevCacheForTesting();
  chatRequests = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith('https://models.dev/')) return json(MODELS_DEV);
    if (url === `${INFERHUB_BASE_URL}/models` || url.endsWith('/p/open/v1/models')) {
      return json({
        data: [
          { id: 'reasoner-x', object: 'model', owned_by: 'inferhub', tier: 'official' },
          { id: 'platform/chat-model', object: 'model', owned_by: 'platform', tier: 'community' },
          { id: 'inferhub/auto', object: 'model', owned_by: 'inferhub' },
          { id: 'gpt-5.3-codex', object: 'model', owned_by: 'openai', tier: 'official' },
          { id: 'inkling-2-preview', object: 'model', owned_by: 'platform', tier: 'community' },
          { id: 'gpt-image-2.5', object: 'model', owned_by: 'openai', tier: 'official' },
          { id: 'mai-image', object: 'model', owned_by: 'microsoft', tier: 'official' },
          { id: 'mai-voice', object: 'model', owned_by: 'microsoft', tier: 'official' },
          { id: 'moss-image', object: 'model', owned_by: 'platform', tier: 'community' },
          { id: 'z-image-turbo', object: 'model', owned_by: 'platform', tier: 'community' },
          { id: 'voxtral-mini-tts', object: 'model', owned_by: 'mistral', tier: 'official' },
          { id: 'gpt-live-transcribe', object: 'model', owned_by: 'openai', tier: 'official' },
          { id: 'bge-m3', object: 'model', owned_by: 'platform', tier: 'community' },
          { id: 'arctic-embed-l', object: 'model', owned_by: 'platform', tier: 'community' },
          { id: 'whisper-large', object: 'model', owned_by: 'openai', tier: 'official' },
        ],
      });
    }
    if (url.endsWith('/chat/completions')) {
      chatRequests.push({
        url,
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return sse([
        { choices: [{ delta: { reasoning_content: 'Think.' } }] },
        {
          choices: [{ delta: { content: 'PEAR' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 4, completion_tokens: 2 },
        },
      ]);
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  await warmModelsDevCache();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

async function stream(provider: InferHubProvider, request: Partial<StreamRequest>) {
  const events: ProviderEvent[] = [];
  for await (const event of provider.streamResponse({
    model: 'reasoner-x',
    systemPrompt: 'system',
    messages: [{ role: 'user', content: 'hi' }],
    ...request,
  })) {
    events.push(event);
  }
  return events;
}

describe('InferHubProvider catalog', () => {
  it('shows every chat model and excludes media, speech and embedding rows', async () => {
    const provider = new InferHubProvider(config());
    await provider.refreshModels(true);
    const models = provider.listModels();
    const ids = models.map((model) => model.id);

    expect(ids).toEqual([
      'reasoner-x',
      'platform/chat-model',
      'inferhub/auto',
      'gpt-5.3-codex',
      'inkling-2-preview',
    ]);
    expect(ids).not.toContain('gpt-image-2.5');
    expect(ids).not.toContain('mai-image');
    expect(ids).not.toContain('mai-voice');
    expect(ids).not.toContain('moss-image');
    expect(ids).not.toContain('z-image-turbo');
    expect(ids).not.toContain('voxtral-mini-tts');
    expect(ids).not.toContain('gpt-live-transcribe');
    expect(ids).not.toContain('bge-m3');
    expect(ids).not.toContain('arctic-embed-l');
  });

  it('fills context and reasoning from the upstream lab and keeps the gateway tier', async () => {
    const provider = new InferHubProvider(config());
    await provider.refreshModels(true);
    const byId = new Map(provider.listModels().map((model) => [model.id, model]));

    expect(byId.get('reasoner-x')).toMatchObject({
      contextWindow: 100_000,
      contextVerified: true,
      maxOutputTokens: 8_000,
      vision: true,
      supportsAttachments: true,
      canReason: true,
      reasoningLevels: ['low', 'high'],
      creditsLabel: 'official',
      isGeneric: true,
    });
    expect(byId.get('reasoner-x')?.costPerMInputTokens).toBeUndefined();
    expect(byId.get('reasoner-x')?.costPerMOutputTokens).toBeUndefined();
    expect(byId.get('platform/chat-model')?.name).toBe('platform/chat-model');
    expect(byId.get('platform/chat-model')?.creditsLabel).toBe('community');
    expect(byId.get('inferhub/auto')?.name).toBe('InferHub Auto');
    // Unknown windows stay unknown instead of being invented.
    expect(byId.get('gpt-5.3-codex')?.contextWindow).toBe(0);
  });

  it('leaves an empty catalog on an unauthorized response', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith('https://models.dev/')) return json({});
      return json({ error: { code: 'invalid_api_key', message: 'bad key' } }, 401);
    }) as typeof fetch;
    const provider = new InferHubProvider(config());
    await provider.refreshModels(true);
    expect(provider.listModels()).toEqual([]);
  });
});

describe('InferHubProvider requests', () => {
  it('sends bearer auth and only the reasoning effort the model declares', async () => {
    const provider = new InferHubProvider(config());
    await provider.refreshModels(true);
    await stream(provider, { reasoningLevel: 'medium' });
    await stream(provider, { reasoningLevel: 'high' });

    expect(chatRequests).toHaveLength(2);
    expect(chatRequests[0]!.url).toBe(`${INFERHUB_BASE_URL}/chat/completions`);
    expect(chatRequests[0]!.headers.get('authorization')).toBe('Bearer ih_synthetic_key');
    expect(chatRequests[0]!.body.reasoning_effort).toBeUndefined();
    expect(chatRequests[1]!.body.reasoning_effort).toBe('high');
  });

  it('honours a configured endpoint override such as the open pool surface', async () => {
    const provider = new InferHubProvider(
      config({ baseUrl: 'https://api.inferhub.sh/p/open/v1' }),
    );
    await stretch(provider);
    expect(chatRequests[0]!.url).toBe('https://api.inferhub.sh/p/open/v1/chat/completions');
  });

  it('streams reasoning_content deltas', async () => {
    const provider = new InferHubProvider(config());
    await provider.refreshModels(true);
    const events = await stream(provider, {});
    expect(
      events.some((event) => event.type === 'thinking_delta' && event.thinking === 'Think.'),
    ).toBe(true);
    expect(
      events.some((event) => event.type === 'content_delta' && event.content === 'PEAR'),
    ).toBe(true);
  });
});

async function stretch(provider: InferHubProvider) {
  for await (const _event of provider.streamResponse({
    model: 'platform/chat-model',
    systemPrompt: 'system',
    messages: [{ role: 'user', content: 'hi' }],
  })) {
    // drain
  }
}
