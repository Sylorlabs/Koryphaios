import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { ProviderConfig } from '@koryphaios/shared';
import { OrcaRouterProvider, ORCAROUTER_BASE_URL } from '../orcarouter';
import { __resetModelsDevCacheForTesting } from '../models-dev';
import type { ProviderEvent, StreamRequest } from '../types';

const originalFetch = globalThis.fetch;
let chatRequests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
let catalogRequests: Array<{ url: string; headers: Headers }> = [];

function config(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    name: 'orcarouter',
    apiKey: 'sk-orca-synthetic',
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
  anthropic: {
    models: {
      'claude-sonnet-4.6': {
        id: 'claude-sonnet-4.6',
        reasoning: true,
        reasoning_options: [{ type: 'effort', values: ['low', 'medium', 'high', 'max'] }],
        limit: { context: 1_000_000, output: 128_000 },
        modalities: { input: ['text', 'image'], output: ['text'] },
      },
    },
  },
};

beforeEach(() => {
  __resetModelsDevCacheForTesting();
  chatRequests = [];
  catalogRequests = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith('https://models.dev/')) return json(MODELS_DEV);
    if (url === 'https://api.orcarouter.ai/api/pricing') {
      return json({
        success: true,
        data: [
          {
            model_name: 'deepseek/deepseek-v4.1-flash-1214-free',
            display_name: 'DeepSeek: DeepSeek V4.1 Flash 1214 (Free)',
            context_length: 1_048_576,
            max_completion_tokens: 384_000,
            input_modalities: ['text', 'image'],
            output_modalities: ['text'],
            supported_parameters: ['reasoning', 'reasoning_effort', 'tools'],
            is_free_tier: true,
          },
          {
            model_name: 'openai/gpt-4o-mini',
            display_name: 'OpenAI: GPT-4o-mini',
            context_length: 128_000,
            max_completion_tokens: 16_384,
            input_modalities: ['text', 'image', 'file'],
            output_modalities: ['text'],
            supported_parameters: ['tools', 'temperature', 'top_p'],
          },
        ],
      });
    }
    if (url === `${ORCAROUTER_BASE_URL}/models`) {
      catalogRequests.push({ url, headers: new Headers(init?.headers) });
      return json({
        object: 'list',
        data: [
          {
            id: 'anthropic/claude-sonnet-4.6',
            object: 'model',
            owned_by: 'Anthropic',
            supported_endpoint_types: ['anthropic', 'openai'],
            endpoint_capabilities: ['chat_completions', 'anthropic_messages'],
            name: 'Anthropic: Claude Sonnet 4.6',
            context_length: 1_000_000,
            max_completion_tokens: 128_000,
            architecture: {
              input_modalities: ['text', 'image', 'file'],
              output_modalities: ['text'],
            },
            pricing: {
              prompt: '0.0000030000',
              completion: '0.0000150000',
              prompt_per_million: '3.000000',
              completion_per_million: '15.000000',
              input_cache_read: '0.0000003000',
            },
            supported_parameters: ['reasoning', 'reasoning_effort', 'tools', 'temperature'],
          },
          {
            id: 'openai/gpt-4o-mini',
            object: 'model',
            owned_by: 'OpenAI',
            supported_endpoint_types: ['openai'],
            endpoint_capabilities: ['chat_completions'],
            name: 'OpenAI: GPT-4o-mini',
            context_length: 128_000,
            max_completion_tokens: 16_384,
            architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
            pricing: { prompt: '0.0000001500', completion: '0.0000006000' },
            supported_parameters: ['tools', 'temperature'],
          },
          {
            id: 'deepseek/deepseek-v4.1-flash-1214-free',
            object: 'model',
            owned_by: 'DeepSeek',
            supported_endpoint_types: ['openai'],
            endpoint_capabilities: ['chat_completions'],
            name: 'DeepSeek: DeepSeek V4.1 Flash 1214 (Free)',
            pricing: { request: '0.000000' },
          },
          {
            id: 'z-ai/glm-5.3-flash-free',
            object: 'model',
            owned_by: 'z-ai',
            supported_endpoint_types: ['openai'],
            endpoint_capabilities: ['chat_completions'],
            name: 'Z.ai: GLM 5.3 Flash (Free)',
            pricing: { request: '0.000000' },
          },
          {
            id: 'orcarouter/free',
            object: 'model',
            created: 0,
            owned_by: 'orcarouter',
            supported_endpoint_types: ['openai'],
            router: { builtin: true },
          },
          {
            id: 'orcarouter/pod',
            object: 'model',
            created: 0,
            owned_by: 'orcarouter',
            supported_endpoint_types: ['openai'],
            router: { builtin: true },
          },
          {
            id: 'google/gemini-2.5-flash-image',
            object: 'model',
            owned_by: 'Google',
            supported_endpoint_types: ['gemini'],
            endpoint_capabilities: ['gemini_generate'],
            pricing: { request: '0.040000' },
          },
          {
            id: 'codex-auto-review',
            object: 'model',
            owned_by: 'custom',
            supported_endpoint_types: [],
            pricing: { prompt: '0.0000002000', completion: '0.0000012000' },
          },
        ],
      });
    }
    if (url === `${ORCAROUTER_BASE_URL}/chat/completions`) {
      chatRequests.push({
        url,
        headers: new Headers(init?.headers),
        body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
      });
      return sse([
        { choices: [{ delta: { reasoning_content: 'Think.' } }] },
        {
          choices: [{ delta: { content: 'PEAR' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 4, completion_tokens: 2, cost_usd: 0.0005 },
        },
      ]);
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

async function stream(provider: OrcaRouterProvider, request: Partial<StreamRequest>) {
  const events: ProviderEvent[] = [];
  for await (const event of provider.streamResponse({
    model: 'anthropic/claude-sonnet-4.6',
    systemPrompt: 'system',
    messages: [{ role: 'user', content: 'hi' }],
    ...request,
  })) {
    events.push(event);
  }
  return events;
}

describe('OrcaRouterProvider catalog', () => {
  it('lists chat and router rows only and consumes catalog pricing and capabilities', async () => {
    const provider = new OrcaRouterProvider(config());
    await provider.refreshModels(true);
    const models = provider.listModels();
    const byId = new Map(models.map((model) => [model.id, model]));

    expect(catalogRequests).toHaveLength(1);
    expect(catalogRequests[0]!.headers.get('authorization')).toBe('Bearer sk-orca-synthetic');
    expect([...byId.keys()].sort()).toEqual([
      'anthropic/claude-sonnet-4.6',
      'deepseek/deepseek-v4.1-flash-1214-free',
      'openai/gpt-4o-mini',
      'orcarouter/free',
      'orcarouter/pod',
      'z-ai/glm-5.3-flash-free',
    ]);
    expect(byId.has('google/gemini-2.5-flash-image')).toBe(false);
    expect(byId.has('codex-auto-review')).toBe(false);

    expect(byId.get('anthropic/claude-sonnet-4.6')).toMatchObject({
      name: 'Anthropic: Claude Sonnet 4.6',
      contextWindow: 1_000_000,
      contextVerified: true,
      maxOutputTokens: 128_000,
      vision: true,
      supportsAttachments: true,
      functionCall: true,
      canReason: true,
      // models.dev supplies the richer lab ladder after the gateway facts.
      reasoningLevels: ['low', 'medium', 'high', 'max'],
      costPerMInputTokens: 3,
      costPerMOutputTokens: 15,
      costPerMInputCached: 0.3,
      creditsLabel: '$3 in / $15 out per 1M',
      isGeneric: false,
    });

    expect(byId.get('openai/gpt-4o-mini')).toMatchObject({
      contextWindow: 128_000,
      costPerMInputTokens: 0.15,
      costPerMOutputTokens: 0.6,
      vision: true,
      functionCall: true,
    });

    // Thin -free rows are filled from the public /api/pricing catalog and are
    // explicitly free (pricing.request 0), never a zero placeholder price.
    expect(byId.get('deepseek/deepseek-v4.1-flash-1214-free')).toMatchObject({
      contextWindow: 1_048_576,
      contextVerified: true,
      maxOutputTokens: 384_000,
      vision: true,
      canReason: true,
      reasoningLevels: ['low', 'medium', 'high'],
      costPerMInputTokens: 0,
      costPerMOutputTokens: 0,
      creditsLabel: 'Free',
      isGeneric: false,
    });
    expect(byId.get('z-ai/glm-5.3-flash-free')).toMatchObject({
      costPerMInputTokens: 0,
      costPerMOutputTokens: 0,
      creditsLabel: 'Free',
    });
    expect(byId.get('orcarouter/free')).toMatchObject({
      name: 'OrcaRouter Free',
      costPerMInputTokens: 0,
      creditsLabel: 'Free',
    });
    expect(byId.get('orcarouter/pod')).toMatchObject({ name: 'OrcaRouter Pod' });
    expect(byId.get('orcarouter/pod')?.costPerMInputTokens).toBeUndefined();
    expect(byId.get('orcarouter/pod')?.costPerMOutputTokens).toBeUndefined();
  });

  it('leaves an empty catalog on an unauthorized response', async () => {
    globalThis.fetch = (async () => json({ error: { message: 'invalid key' } }, 401)) as typeof fetch;
    const provider = new OrcaRouterProvider(config());
    await provider.refreshModels(true);
    expect(provider.listModels()).toEqual([]);
  });
});

describe('OrcaRouterProvider requests', () => {
  it('opts into cost reporting and forwards reasoning effort and reported cost', async () => {
    const provider = new OrcaRouterProvider(config());
    await provider.refreshModels(true);
    const events = await stream(provider, {
      model: 'anthropic/claude-sonnet-4.6',
      reasoningLevel: 'high',
      tools: [
        {
          name: 'lookup',
          description: 'Look up',
          input_schema: { type: 'object', properties: {} },
        },
      ],
    });

    expect(events.some((event) => event.type === 'thinking_delta' && event.thinking === 'Think.')).toBe(true);
    expect(events.some((event) => event.type === 'content_delta' && event.content === 'PEAR')).toBe(true);
    expect(
      events.some((event) => event.type === 'usage_update' && event.reportedCostUsd === 0.0005),
    ).toBe(true);

    expect(chatRequests).toHaveLength(1);
    const request = chatRequests[0]!;
    expect(request.headers.get('authorization')).toBe('Bearer sk-orca-synthetic');
    expect(request.headers.get('x-orcarouter-include-cost')).toBe('true');
    expect(request.body.model).toBe('anthropic/claude-sonnet-4.6');
    expect(request.body.reasoning_effort).toBe('high');
    expect(request.body.stream).toBe(true);
    expect(request.body.max_completion_tokens).toBeUndefined();
    expect(request.body.max_tokens).toBeUndefined();
  });

  it('omits reasoning_effort on a model with no reasoning support', async () => {
    const provider = new OrcaRouterProvider(config());
    await provider.refreshModels(true);
    await stream(provider, { model: 'openai/gpt-4o-mini', reasoningLevel: 'high' });
    expect(chatRequests[0]!.body.reasoning_effort).toBeUndefined();
  });
});
