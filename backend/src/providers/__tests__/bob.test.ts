import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { ProviderConfig } from '@koryphaios/shared';
import {
  BobProvider,
  BOB_BASE_URL,
  BOB_USER_AGENT,
  bobRequestHeaders,
  __resetBobRoutingCacheForTesting,
} from '../bob';
import { __resetModelsDevCacheForTesting } from '../models-dev';
import type { ProviderEvent, StreamRequest } from '../types';

const originalFetch = globalThis.fetch;
let catalogRequests: Array<{ url: string; headers: Headers }> = [];
let chatRequests: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
let profileRequests: Array<{ url: string; headers: Headers }> = [];
let profileStatus = 200;

function config(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    name: 'bob',
    apiKey: 'synthetic-bob-key',
    baseUrl: BOB_BASE_URL,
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

function catalog(): Response {
  return json({
    data: [
      {
        model_name: 'premium',
        model_info: {
          exposed: true,
          max_input_tokens: 200_000,
          max_output_tokens: 64_000,
          supports_vision: true,
        },
      },
      {
        model_name: 'fast',
        model_info: {
          exposed: true,
          max_input_tokens: 128_000,
          max_tokens: 16_000,
          supports_vision: false,
        },
      },
      {
        model_name: 'wxO-model',
        model_info: {
          exposed: true,
          max_input_tokens: 1_000_000,
          max_output_tokens: 64_000,
          input_cost_per_token: 0.000001,
          output_cost_per_token: 0.000002,
        },
      },
      {
        model_name: 'gpt-oss-20b',
        model_info: {
          exposed: true,
          max_input_tokens: 131_072,
          max_output_tokens: 32_768,
        },
      },
      {
        model_name: 'hidden-preview',
        model_info: { exposed: false, max_input_tokens: 1000 },
      },
      {
        model_name: 'bad-flag',
        model_info: { exposed: 'yes', max_input_tokens: 1000 },
      },
      { model_name: 'missing-info' },
    ],
  });
}

beforeEach(() => {
  __resetModelsDevCacheForTesting();
  __resetBobRoutingCacheForTesting();
  catalogRequests = [];
  chatRequests = [];
  profileRequests = [];
  profileStatus = 200;
  delete process.env.BOB_TEAM_ID;
  delete process.env.BOB_INSTANCE_ID;
  delete process.env.IBM_BOB_TEAM_ID;
  delete process.env.IBM_BOB_INSTANCE_ID;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith('https://models.dev/')) return json({});
    if (url === 'https://api.us-east.bob.ibm.com/admin/v1/profile') {
      profileRequests.push({ url, headers: new Headers(init?.headers) });
      if (profileStatus !== 200) return json({ error: { message: 'denied' } }, profileStatus);
      return json({
        instances: [
          {
            instance_id: 'instance-from-profile',
            instance_status: 'active',
            teams: [{ id: 'team-from-profile' }],
          },
        ],
      });
    }
    if (url === `${BOB_BASE_URL}/model/info`) {
      catalogRequests.push({ url, headers: new Headers(init?.headers) });
      return catalog();
    }
    if (url === `${BOB_BASE_URL}/chat/completions`) {
      const headers = new Headers(init?.headers);
      chatRequests.push({
        url,
        headers,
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
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

async function stream(provider: BobProvider, request: Partial<StreamRequest>) {
  const events: ProviderEvent[] = [];
  for await (const event of provider.streamResponse({
    model: 'premium',
    systemPrompt: 'system',
    messages: [{ role: 'user', content: 'hi' }],
    ...request,
  })) {
    events.push(event);
  }
  return events;
}

describe('BobProvider catalog', () => {
  it('reads /model/info, sends Apikey auth, hides unexposed rows and ingests limits', async () => {
    process.env.BOB_TEAM_ID = 'team-123';
    const provider = new BobProvider(config());
    await provider.refreshModels(true);
    const models = provider.listModels();

    expect(catalogRequests).toHaveLength(1);
    expect(catalogRequests[0]!.headers.get('authorization')).toBe('Apikey synthetic-bob-key');
    expect(catalogRequests[0]!.headers.get('x-team-id')).toBe('team-123');
    expect(catalogRequests[0]!.headers.get('user-agent')).toBe(BOB_USER_AGENT);

    expect(models.map((model) => model.id)).toEqual([
      'premium',
      'fast',
      'wxO-model',
      'gpt-oss-20b',
    ]);
    expect(models[0]).toMatchObject({
      name: 'IBM Bob Premium',
      contextWindow: 200_000,
      contextVerified: true,
      maxOutputTokens: 64_000,
      vision: true,
      supportsAttachments: true,
      canReason: true,
      reasoningLevels: ['low', 'medium', 'high'],
      costPerMInputTokens: 1,
      costPerMOutputTokens: 1,
    });
    expect(models[1]).toMatchObject({
      name: 'IBM Bob Fast',
      contextWindow: 128_000,
      maxOutputTokens: 16_000,
      vision: false,
      supportsAttachments: false,
      costPerMInputTokens: 0.5 * 0.8333,
      costPerMOutputTokens: 0.5 * 0.8333,
    });
    expect(models[2]).toMatchObject({
      name: 'IBM Bob wxO',
      contextWindow: 1_000_000,
      maxOutputTokens: 64_000,
      canReason: false,
      costPerMInputTokens: 1,
      costPerMOutputTokens: 2,
    });
    expect(models[3]).toMatchObject({
      name: 'IBM Bob GPT-OSS 20B',
      costPerMInputTokens: 0,
      costPerMOutputTokens: 0,
      creditsLabel: 'Free',
    });
  });

  it('leaves an empty catalog on an unauthorized response', async () => {
    globalThis.fetch = (async () => json({ error: { message: 'invalid key' } }, 401)) as typeof fetch;
    const provider = new BobProvider(config());
    await provider.refreshModels(true);
    expect(provider.listModels()).toEqual([]);
  });
});

describe('BobProvider requests', () => {
  it('discovers x-instance-id and x-team-id from /admin/v1/profile once', async () => {
    const provider = new BobProvider(config());
    await provider.refreshModels(true);
    await stream(provider, {});
    expect(profileRequests).toHaveLength(1);
    expect(profileRequests[0]!.headers.get('user-agent')).toBe(BOB_USER_AGENT);
    expect(profileRequests[0]!.headers.get('authorization')).toBe('Apikey synthetic-bob-key');
    expect(catalogRequests[0]!.headers.get('x-instance-id')).toBe('instance-from-profile');
    expect(catalogRequests[0]!.headers.get('x-team-id')).toBe('team-from-profile');
    expect(chatRequests[0]!.headers.get('x-instance-id')).toBe('instance-from-profile');
    expect(chatRequests[0]!.headers.get('x-team-id')).toBe('team-from-profile');
  });

  it('still uses the catalog when profile discovery is denied', async () => {
    process.env.BOB_TEAM_ID = 'team-configured';
    profileStatus = 403;
    const provider = new BobProvider(config());
    await provider.refreshModels(true);
    await stream(provider, {});
    expect(profileRequests).toHaveLength(1);
    expect(catalogRequests[0]!.headers.get('x-team-id')).toBe('team-configured');
    expect(chatRequests[0]!.headers.get('x-team-id')).toBe('team-configured');
    expect(chatRequests[0]!.headers.get('x-instance-id')).toBeNull();
  });

  it('sends Apikey auth, max_tokens, strips unsupported fields and forwards reasoning effort', async () => {
    process.env.BOB_INSTANCE_ID = 'instance-9';
    process.env.BOB_TEAM_ID = 'team-9';
    const provider = new BobProvider(config());
    await provider.refreshModels(true);
    const events = await stream(provider, {
      reasoningLevel: 'high',
      maxTokens: 2048,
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
    expect(chatRequests).toHaveLength(1);
    const request = chatRequests[0]!;
    expect(request.headers.get('authorization')).toBe('Apikey synthetic-bob-key');
    expect(request.headers.get('x-instance-id')).toBe('instance-9');
    expect(request.headers.get('x-team-id')).toBe('team-9');
    expect(request.body.max_tokens).toBe(16_000);
    expect(request.body.max_completion_tokens).toBeUndefined();
    expect(request.body.store).toBeUndefined();
    expect(request.body.prompt_cache_key).toBeUndefined();
    expect(request.body.reasoning_effort).toBe('high');
    const tools = request.body.tools as Array<{ function?: Record<string, unknown> }>;
    expect(tools[0]?.function?.strict).toBeUndefined();
  });

  it('omits reasoning_effort on routes without reasoning support', async () => {
    const provider = new BobProvider(config());
    await provider.refreshModels(true);
    await stream(provider, { model: 'fast', reasoningLevel: 'high' });
    expect(chatRequests[0]!.body.reasoning_effort).toBeUndefined();
  });

  it('uses Bearer only for a JWT-shaped token and honors config headers', () => {
    expect(
      bobRequestHeaders('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature', {
        'x-team-id': 'team-from-config',
      }),
    ).toMatchObject({
      Authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature',
      'x-team-id': 'team-from-config',
    });
    expect(bobRequestHeaders('plain-key')).toMatchObject({
      Authorization: 'Apikey plain-key',
      'User-Agent': BOB_USER_AGENT,
    });
  });
});
