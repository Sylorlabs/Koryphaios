import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  IMPLEMENTED_PROVIDERS,
  PROVIDER_ENV_VARS,
  providerSupport,
  type ModelDef,
  type ProviderConfig,
} from '@koryphaios/shared';
import { getVerifyUrl } from '../api-endpoints';
import { CanTrustAIProvider } from '../cantrustai';
import { catalogRefreshTier } from '../catalog-refresh';
import { classifyProviderDiagnostic } from '../provider-diagnostics';
import { getProviderDisplay } from '../provider-display';
import type { StreamRequest } from '../types';

/**
 * Row shapes follow the two public catalogs at https://api.cantrustai.xyz
 * (33 models each, read 2026-12-01), trimmed to the fields the adapter reads.
 */
const catalogRow = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: `Name of ${id}`,
  context_length: 1_000_000,
  architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] },
  // The discounted rate, which holds only below the per-request subsidy cap.
  pricing: { prompt: '0.0000000001', completion: '0.0000000005' },
  top_provider: { context_length: 1_000_000, max_completion_tokens: 128_000 },
  supported_parameters: ['max_tokens', 'reasoning', 'seed', 'temperature', 'tools', 'top_p'],
  default_parameters: { temperature: null },
  ...extra,
});

const CATALOG = [
  catalogRow('openai/gpt-6-luna', {
    supported_parameters: ['max_tokens', 'reasoning', 'seed', 'tools', 'verbosity'],
    reasoning: { mandatory: false, supported_efforts: ['max', 'high', 'low', 'none'] },
  }),
  catalogRow('xiaomi/mimo-v2.6-flash', { reasoning: { mandatory: false } }),
  catalogRow('vendor/plain', { supported_parameters: ['temperature'] }),
  catalogRow('old/model'),
  catalogRow('google/image-model', {
    architecture: { input_modalities: ['text'], output_modalities: ['image', 'text'] },
  }),
];

const storefront = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  listed: true,
  kind: 'text',
  discountPercent: 99.9,
  maxSubsidyUsd: 0.01,
  pricing: { inputPerMToken: 0.09999999999999999, outputPerMToken: 0.5 },
  ...extra,
});

const STOREFRONT = [
  storefront('openai/gpt-6-luna'),
  storefront('xiaomi/mimo-v2.6-flash'),
  storefront('vendor/plain'),
  storefront('old/model', { listed: false }),
  storefront('google/image-model', { kind: 'image' }),
];

const originalFetch = globalThis.fetch;
let chatBodies: Record<string, any>[] = [];
let storefrontDown = false;
let catalogAuthorization: (string | null)[] = [];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  chatBodies = [];
  storefrontDown = false;
  catalogAuthorization = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === 'https://api.cantrustai.xyz/api/v1/models') {
      catalogAuthorization.push(new Headers(init?.headers).get('authorization'));
      return json({ data: CATALOG });
    }
    if (url === 'https://api.cantrustai.xyz/api/models') {
      return storefrontDown ? json({}, 500) : json({ models: STOREFRONT });
    }
    if (url === 'https://api.cantrustai.xyz/v1/chat/completions') {
      chatBodies.push(JSON.parse(String(init?.body)));
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }
    // models.dev refreshes in the background; nothing here depends on it.
    return json({});
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

async function connected() {
  const provider = new CanTrustAIProvider({
    name: 'cantrustai',
    apiKey: 'test-key',
  } as unknown as ProviderConfig);
  await provider.refreshModels(true);
  const models = new Map<string, ModelDef>(provider.listModels().map((m) => [m.id, m]));
  return { provider, models };
}

async function run(provider: CanTrustAIProvider, request: Partial<StreamRequest>) {
  for await (const _event of provider.streamResponse({
    model: 'openai/gpt-6-luna',
    systemPrompt: 'system',
    messages: [{ role: 'user', content: 'hi' }],
    ...request,
  })) {
    // The request body is what these tests inspect.
  }
}

describe('CanTrustAI registration', () => {
  it('is wired as an API-key chat provider verified by its balance route', () => {
    expect(IMPLEMENTED_PROVIDERS).toContain('cantrustai');
    expect(PROVIDER_ENV_VARS.cantrustai.apiKey).toBe('CANTRUSTAI_API_KEY');
    expect(catalogRefreshTier('cantrustai')).toBe('cheap');
    expect(providerSupport('cantrustai').tier).toBe('preview');
    expect(getProviderDisplay('cantrustai')).toMatchObject({
      label: 'CanTrustAI',
      iconPath: '/provider-icons/cantrustai-color.png',
    });
    expect(getVerifyUrl('cantrustai')).toBe('https://api.cantrustai.xyz/v1/balance');
  });

  it('classifies the vendor’s spending errors as usage limits', () => {
    expect(classifyProviderDiagnostic('insufficient_balance', 402)).toBe('usage_limit');
    expect(classifyProviderDiagnostic('daily_limit_reached', 429)).toBe('usage_limit');
  });
});

describe('CanTrustAI catalog', () => {
  it('lists the offered text models without sending the key to the catalog', async () => {
    const { models } = await connected();
    expect([...models.keys()].sort()).toEqual([
      'openai/gpt-6-luna',
      'vendor/plain',
      'xiaomi/mimo-v2.6-flash',
    ]);
    expect(catalogAuthorization.every((value) => value === null)).toBe(true);
  });

  it('maps limits, modalities and the most a request can cost', async () => {
    const { models } = await connected();
    const luna = models.get('openai/gpt-6-luna')!;
    expect(luna).toMatchObject({
      name: 'Name of openai/gpt-6-luna',
      contextWindow: 1_000_000,
      contextVerified: true,
      maxOutputTokens: 128_000,
      vision: true,
      functionCall: true,
      costPerMInputTokens: 0.1,
      costPerMOutputTokens: 0.5,
      creditsLabel: '99.9% off, up to $0.01 per request',
      isGeneric: false,
    });
  });

  it('offers each model’s own reasoning ladder and settings', async () => {
    const { models } = await connected();
    const luna = models.get('openai/gpt-6-luna')!;
    expect(luna.reasoningLevels).toEqual(['none', 'low', 'high', 'max']);
    expect(luna.parameters!.map((p) => p.key)).toEqual(['max_tokens', 'seed', 'verbosity']);
    expect(models.get('xiaomi/mimo-v2.6-flash')!.reasoningLevels).toEqual(['none', 'high']);
    expect(models.get('vendor/plain')!.canReason).toBe(false);
    expect(models.get('vendor/plain')!.reasoningLevels).toBeUndefined();
    expect(models.get('vendor/plain')!.parameters!.map((p) => p.key)).toEqual(['temperature']);
  });

  it('shows no price rather than the discounted one when market prices are missing', async () => {
    storefrontDown = true;
    const { models } = await connected();
    expect(models.get('openai/gpt-6-luna')!.costPerMInputTokens).toBeUndefined();
    expect(models.get('openai/gpt-6-luna')!.contextWindow).toBe(1_000_000);
    expect(models.has('google/image-model')).toBe(false);
  });
});

describe('CanTrustAI requests', () => {
  it('sends the effort, the on/off switch and only supported settings', async () => {
    const { provider } = await connected();
    await run(provider, {
      reasoningLevel: 'max',
      temperature: 0.4,
      modelParameters: { verbosity: 'low', seed: 3, temperature: 0.2 },
    });
    await run(provider, { model: 'xiaomi/mimo-v2.6-flash', reasoningLevel: 'none' });
    await run(provider, { model: 'vendor/plain', reasoningLevel: 'high' });

    expect(chatBodies[0]).toMatchObject({
      reasoning: { effort: 'max' },
      verbosity: 'low',
      seed: 3,
    });
    expect(chatBodies[0].temperature).toBeUndefined();
    expect(chatBodies[0].reasoning_effort).toBeUndefined();
    expect(chatBodies[1].reasoning).toEqual({ enabled: false });
    expect(chatBodies[2].reasoning).toBeUndefined();
  });
});
