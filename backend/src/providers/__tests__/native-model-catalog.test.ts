import { afterEach, expect, test } from 'bun:test';
import type { ProviderConfig } from '@koryphaios/shared';
import { GoogleProvider } from '../google';
import { AnthropicProvider } from '../anthropic';
import { CustomProvider } from '../custom';
import { readAnthropicModel, readGoogleModel } from '../native-model-catalog';
import { __resetModelsDevCacheForTesting } from '../models-dev';

const fetchBefore = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = fetchBefore;
  __resetModelsDevCacheForTesting();
});

function fixture(handler: (url: URL, method: string, headers: Headers) => unknown) {
  __resetModelsDevCacheForTesting();
  globalThis.fetch = (async (input, init) => {
    const req = input instanceof Request ? input : undefined;
    const url = new URL(req?.url ?? String(input));
    if (url.href === 'https://models.dev/api.json') return Response.json({});
    const method = req?.method ?? init?.method ?? 'GET';
    if (method !== 'GET') throw new Error('unexpected synthetic method');
    return Response.json(handler(url, method, new Headers(req?.headers ?? init?.headers)));
  }) as typeof fetch;
}

test('Google exact provider methods, defaults, and output unknown: no model name claims', () => {
  expect(
    readGoogleModel({
      name: 'models/arbitrary-image-name',
      supportedGenerationMethods: ['generateContent'],
      topK: 5,
    }),
  ).toMatchObject({
    output: { state: 'unknown' },
    endpoints: { state: 'stated', values: ['generate-content'] },
    parameters: { state: 'stated', partial: true, values: [{ name: 'top_k', defaultValue: 5 }] },
  });
  expect(
    readGoogleModel({
      name: 'models/arbitrary-chat-name',
      supportedGenerationMethods: ['embedContent'],
    })?.endpoints,
  ).toEqual({
    state: 'stated',
    values: ['embeddings'],
  });
});

test('Anthropic exact input positives and retired lifecycle do not claim output', () => {
  expect(
    readAnthropicModel({
      id: 'fake',
      capabilities: { image_input: { supported: true }, pdf_input: { supported: false } },
    }),
  ).toMatchObject({
    input: { state: 'stated', values: ['image'], partial: true },
    output: { state: 'unknown' },
  });
  expect(
    readAnthropicModel({
      id: 'fake',
      input_modalities: ['image'],
      capabilities: { image_input: { supported: false } },
    })?.input.state,
  ).toBe('conflict');
  expect(readAnthropicModel({ id: 'fake', lifecycle: 'retired' })?.availability).toBe('excluded');
});

test('Google actual fixed endpoint pagination, current account, duplicate conflict, compatible picker', async () => {
  let count = 0;
  fixture((url) => {
    expect(url.origin).toBe('https://generativelanguage.googleapis.com');
    expect(url.pathname).toBe('/v1beta/models');
    expect(url.searchParams.get('key')).toBe('synthetic-key');
    count++;
    if (!url.searchParams.has('pageToken'))
      return {
        models: [
          { name: 'models/plain', supportedGenerationMethods: ['generateContent'] },
          {
            name: 'models/duplicate',
            supportedGenerationMethods: ['generateContent'],
            output_modalities: ['text'],
          },
        ],
        nextPageToken: 'cursor?external=https://ignored.invalid',
      };
    expect(url.searchParams.get('pageToken')).toBe('cursor?external=https://ignored.invalid');
    return {
      models: [
        {
          name: 'models/duplicate',
          supportedGenerationMethods: ['generateContent'],
          output_modalities: ['image'],
        },
        {
          name: 'models/image',
          supportedGenerationMethods: ['generateContent'],
          output_modalities: ['image'],
        },
        { name: 'models/embed', supportedGenerationMethods: ['embedContent'] },
      ],
    };
  });
  const config: ProviderConfig = {
    name: 'google',
    apiKey: 'synthetic-key',
    activeAccountId: 'account-one',
  };
  const provider = new GoogleProvider(config);
  provider.listModels(); // background refresh is shared by explicit await.
  await provider.refreshModels(true);
  expect(count).toBe(2);
  const snapshot = provider.getModelCapabilityCatalog(config);
  expect(snapshot.state).toBe('fresh');
  expect(snapshot.models).toHaveLength(4);
  expect(snapshot.models.find((row) => row.id === 'duplicate')?.output.state).toBe('conflict');
  expect(provider.listModels().map((row) => row.id)).toEqual(['plain']);
  expect(provider.getModelCapabilityCatalog({ ...config, activeAccountId: 'account-two' })).toEqual(
    { state: 'stale', models: [] },
  );
});

test('Actual Anthropic SDK fixed list cursor and unknown custom output; no model name guess', async () => {
  let count = 0;
  fixture((url, _method, headers) => {
    expect(url.origin).toBe('https://synthetic.invalid');
    expect(url.pathname).toBe('/v1/models');
    expect(headers.get('x-api-key')).toBe('synthetic-key');
    count++;
    if (!url.searchParams.has('after_id'))
      return {
        data: [
          { id: 'arbitrary', type: 'model', capabilities: { image_input: { supported: true } } },
        ],
        has_more: true,
        last_id: 'arbitrary',
        first_id: 'arbitrary',
      };
    expect(url.searchParams.get('after_id')).toBe('arbitrary');
    return {
      data: [
        { id: 'retired', type: 'model', lifecycle: 'retired' },
        {
          id: 'native-chat',
          type: 'model',
          output_modalities: ['text'],
          supported_endpoints: ['/v1/messages'],
        },
      ],
      has_more: false,
    };
  });
  const config: ProviderConfig = {
    name: 'custom:anthropic-fixture',
    kind: 'anthropic',
    custom: true,
    baseUrl: 'https://synthetic.invalid',
    apiKey: 'synthetic-key',
    activeAccountId: 'one',
    models: ['retired'],
  };
  const provider = new CustomProvider(config);
  await provider.refreshModels(true);
  expect(count).toBe(2);
  const snapshot = provider.getModelCapabilityCatalog(config);
  expect(snapshot.state).toBe('fresh');
  expect(snapshot.models).toHaveLength(3);
  expect(snapshot.models.find((row) => row.id === 'arbitrary')?.output.state).toBe('unknown');
  expect(
    provider
      .listModels()
      .map((row) => row.id)
      .sort(),
  ).toEqual(['arbitrary', 'native-chat']);
  expect(
    provider.getModelCapabilityCatalog({ ...config, baseUrl: 'https://other.invalid' }).state,
  ).toBe('stale');
});

test('Vertex and unsupported Anthropic deployment do not claim native catalog', () => {
  const vertex: ProviderConfig = { name: 'vertexai', apiKey: 'synthetic-key' };
  expect(new GoogleProvider(vertex).getModelCapabilityCatalog(vertex).state).toBe('not-integrated');
  const other: ProviderConfig = { name: 'bedrock', apiKey: 'synthetic-key' };
  expect(new AnthropicProvider(other, 'bedrock').getModelCapabilityCatalog(other).state).toBe(
    'not-integrated',
  );
});

test('Google failed refresh never leaves prior media evidence fresh', async () => {
  let malformed = false;
  fixture(() =>
    malformed
      ? { invalid: true }
      : {
          models: [
            {
              name: 'models/neutral',
              supportedGenerationMethods: ['generateContent'],
              output_modalities: ['image'],
            },
          ],
        },
  );
  const config: ProviderConfig = { name: 'google', apiKey: 'synthetic' };
  const provider = new GoogleProvider(config);
  await provider.refreshModels(true);
  expect(provider.getModelCapabilityCatalog(config).models[0]?.output).toEqual({
    state: 'stated',
    values: ['image'],
  });
  malformed = true;
  await provider.refreshModels(true);
  expect(provider.getModelCapabilityCatalog(config)).toEqual({ state: 'unavailable', models: [] });
});

test('Google in-flight old account response is discarded, not relabeled', async () => {
  __resetModelsDevCacheForTesting();
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  let catalogGets = 0;
  globalThis.fetch = (async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.href === 'https://models.dev/api.json') return Response.json({});
    expect(url.origin).toBe('https://generativelanguage.googleapis.com');
    catalogGets++;
    entered();
    await waiting;
    return Response.json({
      models: [
        {
          name: 'models/neutral',
          supportedGenerationMethods: ['generateContent'],
          output_modalities: ['image'],
        },
      ],
    });
  }) as typeof fetch;
  const config: ProviderConfig = { name: 'google', apiKey: 'synthetic', activeAccountId: 'old' };
  const provider = new GoogleProvider(config);
  const task = provider.refreshModels(true);
  await started;
  config.activeAccountId = 'new';
  release();
  await task;
  expect(catalogGets).toBe(1);
  expect(provider.getModelCapabilityCatalog(config)).toEqual({ state: 'stale', models: [] });
});

test('Anthropic cached SDK account mutation refuses refresh and leaves no capability proof', async () => {
  let gets = 0;
  fixture((url) => {
    expect(url.origin).toBe('https://synthetic.invalid');
    gets++;
    return {
      data: [{ id: 'neutral', output_modalities: ['image'], supported_endpoints: ['messages'] }],
      has_more: false,
    };
  });
  const config: ProviderConfig = {
    name: 'custom:anthropic-fixture',
    custom: true,
    kind: 'anthropic',
    baseUrl: 'https://synthetic.invalid',
    apiKey: 'synthetic',
    activeAccountId: 'old',
  };
  const provider = new AnthropicProvider(config, config.name);
  await provider.refreshModels(true);
  expect(provider.getModelCapabilityCatalog(config).state).toBe('fresh');
  config.apiKey = 'different-synthetic';
  config.activeAccountId = 'new';
  await provider.refreshModels(true);
  expect(gets).toBe(1);
  expect(provider.getModelCapabilityCatalog(config)).toEqual({ state: 'stale', models: [] });
});
