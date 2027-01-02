import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { ProviderConfig } from '@koryphaios/shared';
import { OpenAIProvider, OpenRouterProvider, XAIProvider } from '../openai';
import { CustomProvider } from '../custom';
import {
  readModelCapability,
  mergeCapabilityRows,
  hasCatalogEndpoint,
  hasCatalogOutput,
} from '../model-capability-catalog';

const realFetch = globalThis.fetch;
let rows: unknown[] = [];
let requests: string[] = [];
let requestAuth: (string | null)[] = [];
let status = 200;
const config: ProviderConfig = {
  name: 'openrouter',
  apiKey: 'synthetic-key',
  disabled: false,
  activeAccountId: 'test-account',
};

beforeEach(() => {
  rows = [];
  requests = [];
  requestAuth = [];
  status = 200;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    requests.push(url);
    requestAuth.push(new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get('authorization'));
    if (url.startsWith('https://models.dev/')) return Response.json({});
    if (
      url.startsWith('https://openrouter.ai/api/v1/models') ||
      url.startsWith('https://synthetic.invalid/v1/models')
    ) {
      return Response.json({ object: 'list', data: rows }, { status });
    }
    throw new Error('Unexpected synthetic request: ' + url);
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('model capability evidence', () => {
  test('separates image input and text output; retains explicit empty and parameter defaults', () => {
    const model = readModelCapability(
      {
        architecture: {
          input_modalities: ['IMAGE', 'text'],
          output_modalities: ['text'],
        },
        endpoints: ['/api/v1/chat/completions'],
        supported_parameters: ['temperature', 'size'],
        default_parameters: { temperature: 0.2, size: 'auto' },
      },
      'image-looking-name',
    );
    expect(model.input).toEqual({ state: 'stated', values: ['image', 'text'] });
    expect(model.output).toEqual({ state: 'stated', values: ['text'] });
    expect(hasCatalogOutput(model, 'image')).toBe(false);
    expect(hasCatalogEndpoint(model, 'chat-completions')).toBe(true);
    expect(model.parameters).toEqual({
      state: 'stated',
      values: [
        { name: 'size', defaultValue: 'auto' },
        { name: 'temperature', defaultValue: 0.2 },
      ],
    });
    expect(readModelCapability({ output_modalities: [] }, 'x').output).toEqual({
      state: 'stated',
      values: [],
    });
    expect(readModelCapability({}, 'gpt-image').output).toEqual({
      state: 'unknown',
    });
  });

  test('rejects contradictory metadata, duplicate rows, arbitrary full URLs and excluded rows', () => {
    const conflict = readModelCapability(
      {
        output_modalities: ['image'],
        architecture: { output_modalities: ['text'] },
      },
      'x',
    );
    expect(conflict.output.state).toBe('conflict');
    expect(hasCatalogOutput(conflict, 'image')).toBe(false);
    const duplicate = mergeCapabilityRows(
      readModelCapability({ output_modalities: ['image'] }, 'dup'),
      readModelCapability({ output_modalities: ['text'] }, 'dup'),
    );
    expect(duplicate.output.state).toBe('conflict');
    const unsafeEndpoint = readModelCapability(
      { endpoints: ['https://malicious.invalid/v1/images/generations'] },
      'x',
    );
    expect(hasCatalogEndpoint(unsafeEndpoint, 'images')).toBe(false);
    expect(unsafeEndpoint.endpoints.state).toBe('unknown');
    expect(
      readModelCapability({ endpoints: [{ provider_name: 'not-a-request-route' }] }, 'x').endpoints
        .state,
    ).toBe('unknown');
    expect(readModelCapability({ endpoints: [] }, 'x').endpoints).toEqual({
      state: 'stated',
      values: [],
    });
    expect(
      hasCatalogOutput(
        readModelCapability({ output_modalities: ['image'], supported_in_api: false }, 'x'),
        'image',
      ),
    ).toBe(false);
  });

  test('OpenRouter actual SDK model list requests all modalities and keeps pre-filter rows', async () => {
    rows = [
      {
        id: 'flux-text',
        output_modalities: ['text'],
        endpoints: ['/api/v1/chat/completions'],
      },
      {
        id: 'plain-name',
        output_modalities: ['image'],
        endpoints: ['/api/v1/images'],
        supported_parameters: [],
      },
      {
        id: 'video-id',
        output_modalities: ['video'],
        endpoints: ['/api/v1/videos'],
      },
      {
        id: 'response-only',
        output_modalities: ['text'],
        endpoints: ['/api/v1/responses'],
      },
      {
        id: 'image-input-only',
        input_modalities: ['image'],
        output_modalities: ['text'],
        endpoints: ['/api/v1/chat/completions'],
      },
      { id: 'bare-unknown' },
      { id: 'dup', output_modalities: ['image'] },
      { id: 'dup', output_modalities: ['text'] },
    ];
    const provider = new OpenRouterProvider({ ...config });
    await provider.refreshModels(true);
    expect(requests.some((url) => url.includes('/models?output_modalities=all'))).toBe(true);
    const catalog = provider.getModelCapabilityCatalog(config);
    expect(catalog.state).toBe('fresh');
    expect(catalog.models.map((model) => model.id)).toEqual([
      'flux-text',
      'plain-name',
      'video-id',
      'response-only',
      'image-input-only',
      'bare-unknown',
      'dup',
    ]);
    expect(catalog.models.find((model) => model.id === 'dup')?.output.state).toBe('conflict');
    const chat = provider.listModels().map((model) => model.apiModelId ?? model.id);
    expect(chat).toContain('flux-text');
    expect(chat).toContain('image-input-only');
    expect(chat).not.toContain('plain-name');
    expect(chat).not.toContain('video-id');
    expect(chat).not.toContain('response-only');
    expect(chat).not.toContain('dup');
    expect(chat).not.toContain('bare-unknown');
    expect(
      provider.getModelCapabilityCatalog({
        ...config,
        activeAccountId: 'other',
      }),
    ).toEqual({ state: 'stale', models: [] });
    expect(provider.getModelCapabilityCatalog({ ...config, apiKey: 'rotated' })).toEqual({
      state: 'stale',
      models: [],
    });
    expect(
      provider.getModelCapabilityCatalog({
        ...config,
        baseUrl: 'https://other.invalid/v1',
      }),
    ).toEqual({ state: 'stale', models: [] });
  });

  test('generic OpenAI-compatible custom declaration is unknown, provider raw evidence survives chat filtering', async () => {
    const custom: ProviderConfig = {
      name: 'custom:capability',
      custom: true,
      kind: 'openai',
      baseUrl: 'https://synthetic.invalid/v1',
      disabled: false,
      models: ['manual-id', 'generator'],
    };
    const provider = new CustomProvider(custom);
    rows = [
      {
        id: 'generator',
        output_modalities: ['image'],
        endpoints: ['/v1/images/generations'],
      },
    ];
    expect(provider.listModels().map(row => row.apiModelId ?? row.id)).toContain('generator');
    const pending = provider.getModelCapabilityCatalog(custom);
    expect(pending.state).toBe('pending');
    expect(pending.models.every(row => row.source === 'user-declared' && row.output.state === 'unknown')).toBe(true);
    expect(requests.filter(url => url.includes('synthetic.invalid'))).toEqual([]);
    expect(await provider.refreshImageCapabilityCatalog?.()).toBe(true);
    expect(requests).toEqual(['https://synthetic.invalid/v1/models']);
    const catalog = provider.getModelCapabilityCatalog(custom);
    expect(catalog.state).toBe('fresh');
    expect(catalog.models).toHaveLength(2);
    expect(catalog.models.find((row) => row.id === 'manual-id')?.output.state).toBe('unknown');
    expect(catalog.models.find((row) => row.id === 'generator')?.source).toBe('provider-catalog');
    expect(provider.listModels().map((row) => row.apiModelId ?? row.id)).not.toContain('generator');
    expect(
      hasCatalogEndpoint(
        catalog.models.find((row) => row.id === 'generator')!,
        'images',
      ),
    ).toBe(true);
    // A failure must not keep previously discovered media evidence actionable.
    status = 401;requests=[];
    expect(await provider.refreshImageCapabilityCatalog?.()).toBe(false);
    expect(requests).toEqual(['https://synthetic.invalid/v1/models']);
    expect(provider.getModelCapabilityCatalog(custom)).toEqual({
      state: 'stale',
      models: [],
    });
    expect(requests).toEqual(['https://synthetic.invalid/v1/models']);
  });

  test("scoped same-transport direct OpenAI reads only the exact configured model catalog", async () => {
    const cfg:ProviderConfig = { name:"openai",disabled:false,baseUrl:"https://synthetic.invalid/v1",apiKey:"synthetic" };
    const provider = new OpenAIProvider(cfg);
    rows=[{id:"image-generator",output_modalities:["image"],endpoints:["/v1/images/generations"]}];
    expect(await provider.refreshImageCapabilityCatalog?.()).toBe(true);
    expect(requests).toEqual(["https://synthetic.invalid/v1/models"]);
    expect(provider.getModelCapabilityCatalog(cfg).state).toBe("fresh");
    expect(requestAuth).toEqual(["Bearer synthetic"]);
    expect(requests).toEqual(["https://synthetic.invalid/v1/models"]);
  });

  test("scoped builtin refuses differing auth/endpoint including keyless placeholder and OpenRouter attribution",()=>{
    const cfg:ProviderConfig={name:"openai",disabled:false,baseUrl:"https://synthetic.invalid/v1",apiKey:"synthetic"};
    for (const denied of [
      {...cfg,headers:{"Authorization":"synthetic override"}},
      {...cfg,apiKey:"",authToken:"synthetic"},
      {...cfg,apiKey:"synthetic",authToken:"other synthetic"},
      {...cfg,apiKey:" "},
      {...cfg,apiKey:undefined},
      {...cfg,baseUrl:undefined},
      {...cfg,baseUrl:"https://synthetic.invalid/v1?mode=alternate"},
    ]) expect(new OpenAIProvider(denied).refreshImageCapabilityCatalog).toBeUndefined();
    expect(new OpenRouterProvider(config).refreshImageCapabilityCatalog).toBeUndefined();
    const xai={name:"xai",disabled:false,apiKey:"synthetic",baseUrl:"https://api.x.ai"};
    expect(typeof new XAIProvider(xai).refreshImageCapabilityCatalog).toBe("function");
    expect(new XAIProvider({...xai,baseUrl:"https://synthetic.invalid/v1"}).refreshImageCapabilityCatalog).toBeUndefined();
    class UnreviewedXAIProvider extends XAIProvider {}
    expect(new UnreviewedXAIProvider(xai).refreshImageCapabilityCatalog).toBeUndefined();
    expect(new CustomProvider({...cfg,name:"custom:terminal",custom:true,kind:"openai",
      baseUrl:"https://synthetic.invalid/v1/images/generations"}).refreshImageCapabilityCatalog).toBeUndefined();
    expect(new CustomProvider({...cfg,name:"custom:empty-dual",custom:true,kind:"openai",
      apiKey:"",authToken:"synthetic"}).refreshImageCapabilityCatalog).toBeUndefined();
    expect(requests).toEqual([]);
  });

  test("scoped truly keyless custom accepts absence of both credentials",async()=>{
    const cfg:ProviderConfig={name:"custom:keyless",custom:true,kind:"openai",disabled:false,baseUrl:"https://synthetic.invalid/v1"};
    const provider=new CustomProvider(cfg);
    rows=[];
    expect(await provider.refreshImageCapabilityCatalog?.()).toBe(true);
    expect(requests).toEqual(["https://synthetic.invalid/v1/models"]);
    expect(requestAuth).toEqual([null]);
  });

  test("unreviewed transport cannot use scoped image metadata refresh", () => {
    const cfg: ProviderConfig = { name:"custom:headers", custom:true, kind:"openai", disabled:false,
      baseUrl:"https://synthetic.invalid/v1", headers:{"x-synthetic":"fixture"} };
    expect(new CustomProvider(cfg).refreshImageCapabilityCatalog).toBeUndefined();
    expect(new CustomProvider({...cfg,headers:undefined,kind:"gemini"}).refreshImageCapabilityCatalog).toBeUndefined();
    class UnreviewedProvider extends OpenAIProvider {}
    expect(new UnreviewedProvider({name:"openai",apiKey:"synthetic",disabled:false}).refreshImageCapabilityCatalog).toBeUndefined();
    expect(new OpenAIProvider({name:"codex-auth",apiKey:"synthetic",disabled:false},"codex-auth").refreshImageCapabilityCatalog).toBeUndefined();
    expect(requests).toEqual([]);
  });

  test('a successful empty catalog is fresh and not unknown', async () => {
    const provider = new OpenAIProvider({
      name: 'openai',
      apiKey: 'synthetic',
      baseUrl: 'https://synthetic.invalid/v1',
      disabled: false,
    });
    await provider.refreshModels(true);
    const snapshot = provider.getModelCapabilityCatalog(provider.config);
    expect(snapshot.state).toBe('fresh');
    expect(snapshot.models).toEqual([]);
  });
});
