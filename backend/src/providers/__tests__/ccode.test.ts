import { afterEach, describe, expect, it } from 'bun:test';
import type { ProviderConfig } from '@koryphaios/shared';
import { CCodeProvider } from '../ccode';
import { resolvePricing } from '../../pricing';
import { ProviderRegistry } from '../registry';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function config(): ProviderConfig {
  return {
    name: 'ccode',
    apiKey: 'synthetic-test-key',
    baseUrl: 'https://api.ccode.si/v1',
    disabled: false,
  } as ProviderConfig;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('CCodeProvider catalog', () => {
  it('uses only the live catalog and maps documented prices, limits, modalities and effort metadata', async () => {
    globalThis.fetch = (async () =>
      json({
        object: 'list',
        data: [
          {
            id: 'claude-opus-5-5',
            object: 'model',
            display_name: 'Claude Opus 5.5',
            context_window: 1_000_000,
            output_limit: 128_000,
            pricing: {
              input: 4,
              output: 20,
              cache_read_usd_per_1m: 0.4,
              cache_write_usd_per_1m: 5,
            },
            reasoning: { efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
            capabilities: { vision: true, tools: true },
            architecture: {
              input_modalities: ['text', 'image'],
              output_modalities: ['text'],
            },
            supported_parameters: ['tools', 'reasoning_effort', 'max_tokens'],
          },
          {
            id: 'kimi-k3.1-pro',
            object: 'model',
            name: 'Kimi K3.1 Pro',
            context_length: 262_144,
            max_output_tokens: 32_768,
            // The public pricing table uses this flat shape (`input`, `cached`,
            // `output`) in USD per million, so the adapter accepts it directly.
            input: 2,
            cached: 0.2,
            output: 10,
            reasoning_efforts: ['low', 'high'],
            capabilities: { vision: false, tools: true },
          },
        ],
      })) as typeof fetch;

    const provider = new CCodeProvider(config());
    await provider.refreshModels(true);
    const models = provider.listModels();

    expect(models).toHaveLength(2);
    expect(models[0]).toMatchObject({
      id: 'claude-opus-5-5',
      name: 'Claude Opus 5.5',
      contextWindow: 1_000_000,
      contextVerified: true,
      maxOutputTokens: 128_000,
      costPerMInputTokens: 4,
      costPerMOutputTokens: 20,
      costPerMInputCached: 0.4,
      costPerMOutputCached: 5,
      canReason: true,
      reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
      vision: true,
      supportsAttachments: true,
      functionCall: true,
      creditsLabel: '$4 in / $20 out per 1M',
      outputModalities: ['text'],
      isGeneric: false,
    });
    // Reasoning is a first-class harness control surfaced through
    // reasoningLevels, so supported_parameters must not duplicate it as a
    // generic settings row.
    expect(models[0].parameters?.map((parameter) => parameter.key)).toEqual(['max_tokens']);
    expect(resolvePricing('ccode', 'claude-opus-5-5')).toMatchObject({
      inPerM: 4,
      outPerM: 20,
      cacheReadPerM: 0.4,
      cacheWritePerM: 5,
      source: 'provider-rate',
    });
    expect(models[1]).toMatchObject({
      id: 'kimi-k3.1-pro',
      contextWindow: 262_144,
      maxOutputTokens: 32_768,
      costPerMInputTokens: 2,
      costPerMOutputTokens: 10,
      costPerMInputCached: 0.2,
      reasoningLevels: ['low', 'high'],
      vision: false,
    });
    expect(provider.isModelCatalogAuthoritative()).toBe(true);
  });

  it('does not invent capabilities or prices omitted by the catalog', async () => {
    globalThis.fetch = (async () =>
      json({ object: 'list', data: [{ id: 'vendor/plain-model' }] })) as typeof fetch;

    const provider = new CCodeProvider(config());
    await provider.refreshModels(true);
    const [model] = provider.listModels();

    expect(model.id).toBe('vendor/plain-model');
    expect(model.vision).toBeUndefined();
    expect(model.canReason).not.toBe(true);
    expect(model.reasoningLevels).toBeUndefined();
    expect(model.costPerMInputTokens).toBeUndefined();
    expect(model.costPerMOutputTokens).toBeUndefined();
    expect(model.creditsLabel).toBeUndefined();
  });

  it('treats a successful empty catalog as a real entitlement result rather than falling back', async () => {
    globalThis.fetch = (async () => json({ object: 'list', data: [] })) as typeof fetch;

    const provider = new CCodeProvider(config());
    await provider.refreshModels(true);

    expect(provider.listModels()).toEqual([]);
    expect(provider.isModelCatalogAuthoritative()).toBe(true);
    expect(provider.getModelDiscoveryError()).toContain('Starter or Pro plan');
  });

  it('does not multiply CCode’s documented per-million prices a second time', async () => {
    globalThis.fetch = (async () =>
      json({
        object: 'list',
        data: [
          {
            id: 'glm-5.3',
            context_window: 200_000,
            pricing: { input: 0.8, output: 2.4 },
          },
        ],
      })) as typeof fetch;

    const provider = new CCodeProvider(config());
    await provider.refreshModels(true);
    const [model] = provider.listModels();

    expect(model.costPerMInputTokens).toBe(0.8);
    expect(model.costPerMOutputTokens).toBe(2.4);
    expect(model.creditsLabel).toBe('$0.8 in / $2.4 out per 1M');
  });
});

describe('CCode connection verification', () => {
  function registry(): ProviderRegistry {
    const instance = Object.create(ProviderRegistry.prototype) as ProviderRegistry;
    Object.assign(instance, {
      providerConfigs: new Map(),
      verificationRecords: new Map(),
      customProviderIds: new Set(),
      acpAgentIds: new Set(),
    });
    return instance;
  }

  it('verifies the credential through /key so a valid empty Free-plan catalog is not a failure', async () => {
    const seen: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      seen.push(url);
      if (url.endsWith('/key')) {
        return json({
          plan: 'free',
          credits: { limit: 0, used: 0, remaining: 0 },
          topup_credits: { remaining: 0 },
          rate_limits: { requests_per_minute: 30, concurrent_requests: 4 },
        });
      }
      return json({ object: 'list', data: [] });
    }) as typeof fetch;

    const result = await registry().verifyConnection('ccode', { apiKey: 'synthetic-test-key' });

    expect(result).toEqual({ success: true });
    expect(seen).toEqual(['https://api.ccode.si/v1/key']);
  });

  it('rejects an unrecognized key payload instead of trusting a bare 200', async () => {
    globalThis.fetch = (async () => json({ ok: true })) as typeof fetch;
    const result = await registry().verifyConnection('ccode', { apiKey: 'synthetic-test-key' });
    expect(result.success).toBe(false);
    expect(result.error).toContain('unrecognized payload');
  });
});
