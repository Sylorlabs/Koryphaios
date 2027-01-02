import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ModelDef, ProviderConfig } from '@koryphaios/shared';
import { __resetInfronReasoningTagsForTesting, InfronProvider } from '../infron';
import { __resetModelsDevCacheForTesting } from '../models-dev';
import { classifyProviderDiagnostic } from '../provider-diagnostics';
import { isRetriableProviderFailure } from '../provider-retry';
import type { ProviderEvent, StreamRequest } from '../types';

/**
 * Row shapes follow the live catalog at https://llm.onerouter.pro/v1/models
 * (564 rows, read 2026-11-30), trimmed to the fields the adapter reads.
 */
const endpoint = (service_tier: string, input: number, output: number) => ({
  service_tier,
  prompt_price: input,
  completion_price: output,
  cache_read_price: input / 10,
});

const row = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  display_name: `Name of ${id}`,
  category_type: 'LLM',
  context_length: 1_050_000,
  max_input_tokens: 922_000,
  max_output_tokens: 128_000,
  input_modalities: ['text', 'image'],
  output_modalities: ['text'],
  supports_function_calling: true,
  supports_vision: true,
  deprecated: false,
  is_display_only: false,
  supported_endpoint_types: ['openai'],
  providers: [endpoint('standard', 0.1, 0.5)],
  ...extra,
});

const CATALOG = [
  row('openai/gpt-6-luna', {
    providers: [
      endpoint('flex', 0.05, 0.25),
      endpoint('standard', 0.1, 0.5),
      endpoint('standard', 0.08, 0.4),
      endpoint('priority', 0.2, 1),
    ],
  }),
  row('deepseek/deepseek-v4-flash', {
    providers: [endpoint('flex', 0.14, 0.28)],
    input_modalities: ['Text'],
    supports_vision: true,
  }),
  row('qwen/plain-model', { supports_function_calling: false }),
  row('openai/gpt-4.1'),
  row('x-ai/grok-4.2-non-reasoning'),
  row('z-ai/glm-5.3:free', {
    supported_endpoint_types: [],
    providers: [endpoint('standard', 0, 0)],
  }),
  row('openai/gpt-5-codex', { supported_endpoint_types: ['openai-response'] }),
  row('openai/tts-1/text-to-audio', { category_type: 'Text To Speech' }),
  row('vendor/no-endpoints', { providers: [] }),
];

const MODELS_DEV = {
  openai: {
    models: {
      'gpt-6-luna': {
        id: 'gpt-6-luna',
        reasoning: true,
        reasoning_options: [{ type: 'effort', values: ['none', 'low', 'high', 'max'] }],
        temperature: false,
        limit: { context: 400_000, output: 64_000 },
        modalities: { input: ['text', 'image'] },
      },
      'gpt-4.1': { id: 'gpt-4.1', reasoning: false, temperature: true },
    },
  },
};

const originalFetch = globalThis.fetch;
let chatBodies: Record<string, any>[] = [];
let chatResponder: () => Response;
let marketplaceDown = false;
let marketplaceAuthorization: string | null | undefined;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const sse = (chunks: unknown[]) =>
  new Response(
    chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } },
  );

beforeEach(() => {
  __resetModelsDevCacheForTesting();
  __resetInfronReasoningTagsForTesting();
  chatBodies = [];
  marketplaceDown = false;
  marketplaceAuthorization = undefined;
  chatResponder = () => sse([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }]);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith('https://infron.ai/api/market/')) {
      marketplaceAuthorization = new Headers(init?.headers).get('authorization');
      if (marketplaceDown) return json({}, 500);
      return json({
        total: 3,
        data: ['z-ai/glm-5.3:free', 'openai/gpt-4.1', 'x-ai/grok-4.2-non-reasoning'].map(
          (model_id_str) => ({ model_id_str }),
        ),
      });
    }
    if (url.startsWith('https://models.dev/')) return json(MODELS_DEV);
    if (url === 'https://llm.onerouter.pro/v1/models') return json({ data: CATALOG });
    if (url === 'https://llm.onerouter.pro/v1/chat/completions') {
      chatBodies.push(JSON.parse(String(init?.body)));
      return chatResponder();
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

async function connected(): Promise<{
  provider: InfronProvider;
  models: Map<string, ModelDef>;
}> {
  const provider = new InfronProvider({
    name: 'infron',
    apiKey: 'sk-test',
  } as unknown as ProviderConfig);
  await provider.refreshModels(true);
  return { provider, models: new Map(provider.listModels().map((m) => [m.id, m])) };
}

async function run(provider: InfronProvider, request: Partial<StreamRequest>) {
  const events: ProviderEvent[] = [];
  for await (const event of provider.streamResponse({
    model: 'openai/gpt-6-luna',
    systemPrompt: 'system',
    messages: [{ role: 'user', content: 'hi' }],
    ...request,
  })) {
    events.push(event);
  }
  return events;
}

describe('Infron catalog', () => {
  it('lists only chat rows that can answer Chat Completions', async () => {
    const { models } = await connected();
    expect([...models.keys()].sort()).toEqual([
      'deepseek/deepseek-v4-flash',
      'openai/gpt-4.1',
      'openai/gpt-6-luna',
      'qwen/plain-model',
      'x-ai/grok-4.2-non-reasoning',
      'z-ai/glm-5.3:free',
    ]);
  });

  it('keeps Infron’s limits over third-party metadata and prices the standard tier', async () => {
    const { models } = await connected();
    const luna = models.get('openai/gpt-6-luna')!;
    expect(luna.name).toBe('Name of openai/gpt-6-luna');
    expect(luna.contextWindow).toBe(1_050_000);
    expect(luna.contextVerified).toBe(true);
    expect(luna.maxOutputTokens).toBe(128_000);
    expect(luna.costPerMInputTokens).toBe(0.08);
    expect(luna.costPerMOutputTokens).toBe(0.4);
    expect(luna.isGeneric).toBe(false);
    expect(luna.speedTiers?.map((tier) => tier.id)).toEqual(['flex', 'priority']);
    expect(models.get('z-ai/glm-5.3:free')!.costPerMInputTokens).toBe(0);
  });

  it('reads image input from modalities, not the unreliable vision flag', async () => {
    const { models } = await connected();
    expect(models.get('deepseek/deepseek-v4-flash')!.vision).toBe(false);
    expect(models.get('qwen/plain-model')!.functionCall).toBeUndefined();
  });

  it('offers the lab ladder within Infron’s values, else Infron’s own', async () => {
    const { models } = await connected();
    // models.dev lists `max`, which Infron does not document.
    expect(models.get('openai/gpt-6-luna')!.reasoningLevels).toEqual(['none', 'low', 'high']);
    // Tagged by the marketplace, no lab entry.
    expect(models.get('z-ai/glm-5.3:free')!.reasoningLevels).toEqual([
      'none',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
    ]);
    expect(models.get('qwen/plain-model')!.canReason).toBe(false);
    expect(models.get('qwen/plain-model')!.reasoningLevels).toBeUndefined();
  });

  it('lets the lab and an explicit non-reasoning id overrule the marketplace tag', async () => {
    const { models } = await connected();
    expect(models.get('openai/gpt-4.1')!.canReason).toBe(false);
    expect(models.get('openai/gpt-4.1')!.reasoningLevels).toBeUndefined();
    expect(models.get('x-ai/grok-4.2-non-reasoning')!.canReason).toBe(false);
  });

  it('offers the documented settings, minus temperature where the lab rejects it', async () => {
    const { models } = await connected();
    const keys = (id: string) => models.get(id)!.parameters!.map((p) => p.key);
    expect(keys('qwen/plain-model')).toEqual([
      'temperature',
      'top_p',
      'frequency_penalty',
      'presence_penalty',
      'max_tokens',
      'seed',
    ]);
    expect(keys('openai/gpt-6-luna')).toEqual([
      'frequency_penalty',
      'presence_penalty',
      'max_tokens',
      'seed',
    ]);
    expect(
      models.get('openai/gpt-6-luna')!.parameters!.find((p) => p.key === 'max_tokens')!.max,
    ).toBe(128_000);
  });

  it('still loads when the marketplace is down, and never sends it the key', async () => {
    marketplaceDown = true;
    const { models } = await connected();
    expect(models.size).toBe(6);
    expect(models.get('openai/gpt-6-luna')!.canReason).toBe(true);
    expect(marketplaceAuthorization).toBeNull();
  });
});

describe('Infron requests', () => {
  it('sends reasoning, settings, usage accounting and the chosen tier', async () => {
    const { provider } = await connected();
    await run(provider, {
      model: 'qwen/plain-model',
      modelParameters: { temperature: 0.2, top_p: 0.9, seed: 7, max_tokens: 900 },
      reasoningLevel: 'high',
    });
    await run(provider, {
      reasoningLevel: 'low',
      speedTier: 'priority',
      temperature: 0.5,
    });
    await run(provider, { model: 'deepseek/deepseek-v4-flash', reasoningLevel: 'max' });
    await run(provider, { speedTier: 'flex' });

    expect(chatBodies[0]).toMatchObject({
      temperature: 0.2,
      top_p: 0.9,
      seed: 7,
      max_completion_tokens: 900,
      usage: { include: true },
    });
    // This model does not reason, so no control is sent.
    expect(chatBodies[0].reasoning).toBeUndefined();
    expect(chatBodies[0].provider).toBeUndefined();
    expect(chatBodies[1].reasoning).toEqual({ effort: 'low' });
    expect(chatBodies[1].reasoning_effort).toBeUndefined();
    expect(chatBodies[1].provider).toEqual({ service_tier: 'priority' });
    expect(chatBodies[1].temperature).toBeUndefined();
    // A flex-only model names its tier; an unoffered effort is not sent.
    expect(chatBodies[2].provider).toEqual({ service_tier: 'flex' });
    expect(chatBodies[2].reasoning).toBeUndefined();
    expect(chatBodies[3].provider).toEqual({ service_tier: 'flex' });
    expect(chatBodies[3].service_tier).toBeUndefined();
  });

  it('reads reasoning_details, the top-level cost and echoes thought signatures', async () => {
    const { provider } = await connected();
    chatResponder = () =>
      sse([
        { choices: [{ delta: { reasoning_details: [{ text: 'thinking' }] } }] },
        {
          choices: [
            {
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_1',
                    thought_signature: 'sig-1',
                    function: { name: 'read', arguments: '{}' },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 4 },
          cost: 0.000123,
        },
      ]);
    const events = await run(provider, { sessionId: 's1' });
    expect(events.find((e) => e.type === 'thinking_delta')?.thinking).toBe('thinking');
    expect(events.find((e) => e.type === 'usage_update')).toMatchObject({
      tokensIn: 10,
      tokensOut: 4,
      reportedCostUsd: 0.000123,
    });

    await run(provider, {
      sessionId: 's1',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', name: 'read', input: {} }] },
        { role: 'tool', tool_call_id: 'call_1', content: 'done' },
      ],
    });
    const assistant = chatBodies[1].messages.find((m: any) => m.role === 'assistant');
    expect(assistant.tool_calls[0].thought_signature).toBe('sig-1');
  });

  it('reports an empty balance as a usage limit and does not retry it', async () => {
    const messages = [
      'Your current credits have been used up and we are unable to process further requests.',
      'Free model requires Team balance greater than $4.499999.',
    ];
    for (const message of messages) {
      expect(classifyProviderDiagnostic(message, 403)).toBe('usage_limit');
      expect(classifyProviderDiagnostic(message, 429)).toBe('usage_limit');
      expect(isRetriableProviderFailure({ message, status: 429 })).toBe(false);
    }

    const { provider } = await connected();
    chatResponder = () =>
      json({ error: { message: messages[0], code: 'insufficient_user_quota' } }, 403);
    const events = await run(provider, {});
    const failure = events.find((e) => e.type === 'error');
    expect(failure?.error).toContain('Infron reports a usage limit');
    expect(failure?.errorTransient).toBe(false);
    expect(chatBodies).toHaveLength(1);
  });
});
