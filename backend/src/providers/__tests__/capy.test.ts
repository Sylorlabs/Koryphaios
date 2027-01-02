import { afterEach, describe, expect, it } from 'bun:test';
import type { ProviderConfig } from '@koryphaios/shared';
import {
  CAPY_API_BASE_URL,
  CAPY_API_DOCS_URL,
  CAPY_API_KEY_HINT,
  CAPY_BASELINE_API_MODELS,
  isCapyAdsOnlyModel,
  modelsFromCapyCatalog,
} from '../capy-runtime';
import { CapyProvider, toCapyThreadPrompt } from '../capy';
import type { ProviderEvent, StreamRequest } from '../types';

const originalFetch = globalThis.fetch;
const SYNTHETIC_KEY = 'capy_test_key_should_not_leak';

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function config(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    name: 'capy',
    apiKey: SYNTHETIC_KEY,
    disabled: false,
    ...overrides,
  } as ProviderConfig;
}

function makeRequest(overrides: Partial<StreamRequest> = {}): StreamRequest {
  return {
    model: 'meta/muse-ember-1.1',
    systemPrompt: '',
    messages: [{ role: 'user', content: 'Say hello' }],
    ...overrides,
  };
}

async function collectEvents(gen: AsyncGenerator<ProviderEvent>): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const ev of gen) {
    events.push(ev);
  }
  return events;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/**
 * Build a Capy thread-stream SSE body from [event, data] frames, using the
 * real wire shape: `event: <name>\ndata: <json>\n\n` (plus an `id:` line on
 * transcript frames, which the provider ignores).
 */
function threadSse(frames: Array<[string, unknown]>): Response {
  const body = frames
    .map(([event, data]) => {
      const idLine = event === 'transcript' ? 'id: ev_0000000000001\n' : '';
      return `${idLine}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    })
    .join('');
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
}

describe('isCapyAdsOnlyModel', () => {
  it('flags -ads slugs', () => {
    expect(isCapyAdsOnlyModel('zai/glm-5.3-flash-ads')).toBe(true);
    expect(isCapyAdsOnlyModel('deepseek/deepseek-v4.1-flash-1214-ads')).toBe(true);
    expect(isCapyAdsOnlyModel('deepseek/deepseek-v4.1-flash-1017-ads')).toBe(true);
    expect(isCapyAdsOnlyModel('capy/some/model-ads')).toBe(true);
  });

  it('does not flag non-ads models', () => {
    expect(isCapyAdsOnlyModel('particle/particle-1')).toBe(false);
    expect(isCapyAdsOnlyModel('meta/muse-ember-1.1')).toBe(false);
    expect(isCapyAdsOnlyModel('openai/gpt-adsorbent')).toBe(false);
  });
});

describe('modelsFromCapyCatalog', () => {
  it('maps limits, efforts, pricing and excludes -ads models', () => {
    const models = modelsFromCapyCatalog([
      {
        id: 'meta/muse-ember-1.1',
        label: 'Muse Ember 1.1',
        limits: { context: 1_050_000, output: 64_000 },
        efforts: ['none', 'low', 'medium', 'high'],
        defaultEffort: 'medium',
        pricing: { input: 0.07, output: 0.35 },
      },
      {
        id: 'particle/particle-1',
        label: 'Particle 1',
        limits: { context: 1_050_000, output: 32_768 },
        efforts: [],
        defaultEffort: null,
        pricing: { input: 0, output: 0 },
      },
      {
        id: 'zai/glm-5.3-flash-ads',
        label: 'GLM Flash (free, ads)',
        limits: { context: 200_000, output: 16_000 },
        efforts: ['low'],
        pricing: { input: 0, output: 0 },
      },
    ]);

    expect(models.map((m) => m.id)).toEqual(['meta/muse-ember-1.1', 'particle/particle-1']);

    const muse = models[0]!;
    expect(muse.name).toBe('Muse Ember 1.1');
    expect(muse.provider).toBe('capy');
    expect(muse.contextWindow).toBe(1_050_000);
    expect(muse.maxOutputTokens).toBe(64_000);
    expect(muse.canReason).toBe(true);
    expect(muse.reasoningLevels).toEqual(['low', 'medium', 'high']);
    expect(muse.costPerMInputTokens).toBe(0.07);
    expect(muse.costPerMOutputTokens).toBe(0.35);
    expect(muse.supportsAttachments).toBe(true);
    expect(muse.supportsStreaming).toBe(true);

    const particle = models[1]!;
    expect(particle.canReason).toBe(false);
    expect(particle.reasoningLevels).toEqual([]);
    expect(particle.costPerMInputTokens).toBe(0);
    expect(particle.costPerMOutputTokens).toBe(0);
  });

  it('omits cost fields (never 0/free) when the catalog publishes no pricing', () => {
    // Regression: Capy's real GET /models rows carry no pricing. Defaulting
    // a missing price to 0 made downstream layers label the paid Muse
    // Ember 1.1 as a free model. Unknown must stay unknown.
    const models = modelsFromCapyCatalog([
      {
        id: 'meta/muse-ember-1.1',
        name: 'Muse Ember 1.1',
        limits: { context: 1_050_000, output: 32_768 },
        efforts: [],
      },
    ]);
    expect(models).toHaveLength(1);
    expect(models[0]!.costPerMInputTokens).toBeUndefined();
    expect(models[0]!.costPerMOutputTokens).toBeUndefined();
    expect('costPerMInputTokens' in models[0]!).toBe(false);
  });

  it('maps the real Capy wire envelope {items} with reasoningModes, no pricing', () => {
    // Shape verified against Capy's OpenAPI (ModelListEncoded/ModelEncoded):
    // { items: [{ id, name, billing, route, reasoningModes, ... }] } — no
    // pricing, limits or efforts fields exist on the wire.
    const models = modelsFromCapyCatalog({
      items: [
        {
          id: 'meta/muse-ember-1.1',
          name: 'Muse Ember 1.1',
          billing: 'Capy API',
          route: 'capy',
          reasoningModes: ['none', 'low', 'medium', 'high'],
          flex: false,
          fast: false,
          pro: false,
          ultrafast: false,
        },
        {
          id: 'zai/glm-5.3-flash-ads',
          name: 'GLM-5.3-Flash (free with ads)',
          billing: 'Capy API',
          route: 'capy',
          reasoningModes: ['low'],
          flex: false,
          fast: false,
          pro: false,
          ultrafast: false,
        },
      ],
      default: { modelId: 'meta/muse-ember-1.1', source: 'platform', skipped: [] },
    });
    expect(models.map((m) => m.id)).toEqual(['meta/muse-ember-1.1']);
    expect(models[0]!.name).toBe('Muse Ember 1.1');
    expect(models[0]!.canReason).toBe(true);
    expect(models[0]!.reasoningLevels).toEqual(['low', 'medium', 'high']);
    expect(models[0]!.costPerMInputTokens).toBeUndefined();
    expect(models[0]!.costPerMOutputTokens).toBeUndefined();
  });

  it('unwraps {data} and {models} envelopes and falls back on name', () => {
    const row = {
      id: 'some/model-x',
      name: 'Model X',
      limits: { context: 128_000, output: 8_000 },
      efforts: ['high'],
      pricing: { input: 1, output: 2 },
    };
    expect(modelsFromCapyCatalog({ data: [row] }).map((m) => m.id)).toEqual(['some/model-x']);
    expect(modelsFromCapyCatalog({ models: [row] })[0]?.name).toBe('Model X');
    expect(modelsFromCapyCatalog([])).toEqual([]);
    expect(modelsFromCapyCatalog(null)).toEqual([]);
  });

  it('baseline catalog has verified non-ads models', () => {
    const models = modelsFromCapyCatalog(CAPY_BASELINE_API_MODELS);
    expect(models.map((m) => m.id)).toEqual(['particle/particle-1', 'meta/muse-ember-1.1']);
    expect(models[0]).toMatchObject({
      contextWindow: 1_050_000,
      costPerMInputTokens: 0,
      costPerMOutputTokens: 0,
    });
    expect(models[1]).toMatchObject({
      contextWindow: 1_050_000,
      costPerMOutputTokens: 0.35,
      costPerMInputTokens: 0.07,
    });
    expect(models.every((m) => !isCapyAdsOnlyModel(m.id))).toBe(true);
  });

  it('API key hint mentions Settings → API, docs URL and -ads refusal', () => {
    expect(CAPY_API_KEY_HINT).toContain('Settings → API');
    expect(CAPY_API_KEY_HINT).toContain('capy_');
    expect(CAPY_API_DOCS_URL).toBe('https://docs.capy.ai/api-reference/authentication');
    expect(CAPY_API_BASE_URL).toBe('https://api.capy.ai/api/v1');
  });
});

describe('toCapyThreadPrompt', () => {
  it('_flattens system + history into one thread message string', () => {
    const prompt = toCapyThreadPrompt(
      makeRequest({
        systemPrompt: 'You are helpful.',
        messages: [
          { role: 'user', content: 'Hi' },
          { role: 'assistant', content: 'Hello' },
          { role: 'tool', content: 'file contents', tool_call_id: 'call_1' },
          { role: 'user', content: 'Thanks' },
        ],
      }),
    );
    expect(prompt).toContain('You are helpful.');
    expect(prompt).toContain('Hi');
    expect(prompt).toContain('Assistant: Hello');
    expect(prompt).toContain('Tool result:');
    expect(prompt).toContain('file contents');
    expect(prompt).toContain('Thanks');
  });
});

describe('CapyProvider.streamResponse', () => {
  it('missing API key copy mentions Settings → API and docs URL', async () => {
    const provider = new CapyProvider(config({ apiKey: undefined }));
    expect(provider.isAvailable()).toBe(false);
    const events = await collectEvents(provider.streamResponse(makeRequest()));

    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('error');
    expect(events[0]?.error).toContain('Settings → API');
    expect(events[0]?.error).toContain(CAPY_API_DOCS_URL);
  });

  it('refuses -ads models with a clear message', async () => {
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return json({});
    }) as typeof fetch;

    const provider = new CapyProvider(config());
    const events = await collectEvents(
      provider.streamResponse(makeRequest({ model: 'zai/glm-5.3-flash-ads' })),
    );

    expect(fetchCalled).toBe(false);
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('error');
    expect(events[0]?.error).toContain('-ads');
    expect(events[0]?.error).toContain('only available inside Capy');
  });

  it('refuses tool-bearing turns honestly instead of faking Kory tool execution', async () => {
    // Capy's OpenAPI has no client-tool surface at all: a thread always runs
    // Capy's own cloud tools. Silently dropping Kory's tools and letting
    // Capy's agent act would lie about which tools ran — refuse instead.
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return json({});
    }) as typeof fetch;

    const provider = new CapyProvider(config());
    const events = await collectEvents(
      provider.streamResponse(
        makeRequest({
          tools: [
            {
              name: 'kory_read_file',
              description: 'Read a file',
              inputSchema: { type: 'object', properties: {} },
            },
          ],
        }),
      ),
    );

    expect(fetchCalled).toBe(false);
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('error');
    expect(events[0]?.error).toContain('cannot run Koryphaios tools');
    expect(events[0]?.error).toContain('Capy');
    expect(events[0]?.error).toContain('1 tool(s) were requested');
    expect(JSON.stringify(events)).not.toContain(SYNTHETIC_KEY);
  });

  it('runs a text-only turn through the real Thread API: create → stream → archive', async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      seen.push({ url, init });
      if (url === `${CAPY_API_BASE_URL}/threads`) {
        return json({ id: 'thread_123', status: 'working' });
      }
      if (url === `${CAPY_API_BASE_URL}/threads/thread_123/stream?until=run`) {
        return threadSse([
          ['status', { threadId: 'thread_123', status: 'working' }],
          ['run', { phase: 'start' }],
          ['turn', { phase: 'start' }],
          ['assistant', { callId: 'call_1', text: 'Hello ' }],
          ['assistant', { callId: 'call_1', text: 'world!' }],
          ['tool_call', { callId: 'call_2', name: 'run_command', text: 'ls' }],
          ['turn', { phase: 'end', outcome: 'settled' }],
          // Committed transcript replaces the live fragments for call_1 —
          // the provider must NOT emit this text a second time.
          ['transcript', { id: 'ev_1', source: 'assistant', text: 'Hello world!', callId: 'call_1' }],
          ['run', { phase: 'end' }],
          ['done', {}],
        ]);
      }
      if (url === `${CAPY_API_BASE_URL}/threads/thread_123/archive`) {
        return json({ id: 'thread_123' });
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;

    const provider = new CapyProvider(config());
    const events = await collectEvents(
      provider.streamResponse(makeRequest({ systemPrompt: 'Be brief.' })),
    );

    // Create → stream → archive, in order, never /chat/completions.
    expect(seen.map((s) => s.url)).toEqual([
      `${CAPY_API_BASE_URL}/threads`,
      `${CAPY_API_BASE_URL}/threads/thread_123/stream?until=run`,
      `${CAPY_API_BASE_URL}/threads/thread_123/archive`,
    ]);
    expect(seen.some((s) => s.url.includes('chat/completions'))).toBe(false);

    const createInit = seen[0]!.init;
    expect(createInit?.method).toBe('POST');
    const createHeaders = new Headers(createInit?.headers);
    expect(createHeaders.get('authorization')).toBe(`Bearer ${SYNTHETIC_KEY}`);
    const createBody = JSON.parse(String(createInit?.body)) as Record<string, unknown>;
    expect(createBody.model).toEqual({ modelId: 'meta/muse-ember-1.1' });
    expect(typeof createBody.requestId).toBe('string');
    expect(String(createBody.message)).toContain('Be brief.');
    expect(String(createBody.message)).toContain('Say hello');
    // No client-tool fields exist in Capy's CreateThreadRequest schema.
    expect('tools' in createBody).toBe(false);

    const streamHeaders = new Headers(seen[1]!.init?.headers);
    expect(streamHeaders.get('authorization')).toBe(`Bearer ${SYNTHETIC_KEY}`);
    expect(streamHeaders.get('accept')).toContain('text/event-stream');

    // Live assistant fragments stream once; the settled transcript for the
    // same callId does not duplicate them.
    expect(events.filter((e) => e.type === 'content_delta').map((e) => e.content)).toEqual([
      'Hello ',
      'world!',
    ]);
    // Capy's own tool activity is display-only and namespaced, never a
    // Kory tool_use the manager would execute.
    const executed = events.filter((e) => e.type === 'tool_executed');
    expect(executed).toHaveLength(1);
    expect(executed[0]?.toolName).toBe('capy:run_command');
    expect(events.some((e) => e.type === 'tool_use_start')).toBe(false);
    expect(events[events.length - 1]).toEqual({ type: 'complete', finishReason: 'end_turn' });
    expect(JSON.stringify(events)).not.toContain(SYNTHETIC_KEY);
  });

  it('emits committed-only assistant text when no live fragment preceded it', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === `${CAPY_API_BASE_URL}/threads`) return json({ id: 'thread_9' });
      if (url.includes('/stream')) {
        return threadSse([
          ['transcript', { id: 'ev_2', source: 'assistant', text: 'Only committed.', callId: 'call_9' }],
          ['done', {}],
        ]);
      }
      return json({});
    }) as typeof fetch;

    const provider = new CapyProvider(config());
    const events = await collectEvents(provider.streamResponse(makeRequest()));
    expect(events.filter((e) => e.type === 'content_delta').map((e) => e.content)).toEqual([
      'Only committed.',
    ]);
    expect(events[events.length - 1]?.type).toBe('complete');
  });

  it('surfaces a Capy stream error frame as a transient error', async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === `${CAPY_API_BASE_URL}/threads`) return json({ id: 'thread_e' });
      if (url.includes('/stream')) {
        return threadSse([['error', { message: 'model overloaded' }], ['done', {}]]);
      }
      return json({});
    }) as typeof fetch;

    const provider = new CapyProvider(config());
    const events = await collectEvents(provider.streamResponse(makeRequest()));
    expect(events.some((e) => e.type === 'error' && e.error === 'model overloaded')).toBe(true);
  });

  it('handles 401 on thread create without leaking the key', async () => {
    globalThis.fetch = (async () =>
      json({ error: { message: 'invalid api key' } }, 401)) as typeof fetch;

    const provider = new CapyProvider(config());
    const events = await collectEvents(provider.streamResponse(makeRequest()));

    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('error');
    expect(events[0]?.error).toContain('401');
    expect(events[0]?.error).toContain('Settings → API');
    expect(events[0]?.error).not.toContain(SYNTHETIC_KEY);
    expect(JSON.stringify(events)).not.toContain(SYNTHETIC_KEY);
  });

  it('handles 429 with a clean message', async () => {
    globalThis.fetch = (async () =>
      json({ error: { message: 'rate limited' } }, 429)) as typeof fetch;

    const provider = new CapyProvider(config());
    const events = await collectEvents(provider.streamResponse(makeRequest()));

    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('error');
    expect(events[0]?.error).toContain('429');
    expect(JSON.stringify(events)).not.toContain(SYNTHETIC_KEY);
  });
});

describe('CapyProvider.listModels', () => {
  it('returns baseline immediately and negative-caches a failing live refresh', async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return json({ error: { message: 'down' } }, 503);
    }) as typeof fetch;

    const provider = new CapyProvider(config());
    const first = provider.listModels();
    expect(first.map((m) => m.id)).toEqual(['particle/particle-1', 'meta/muse-ember-1.1']);

    await new Promise((resolve) => setTimeout(resolve, 10));
    const second = provider.listModels();
    expect(second.map((m) => m.id)).toEqual(first.map((m) => m.id));
    expect(calls).toBe(1);
  });

  it('refreshes to a live catalog via GET /models with Bearer auth', async () => {
    const seenUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      seenUrls.push(url);
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe(`Bearer ${SYNTHETIC_KEY}`);
      return json({
        data: [
          {
            id: 'live/model-1',
            label: 'Live Model 1',
            limits: { context: 256_000, output: 16_000 },
            efforts: ['low', 'high'],
            pricing: { input: 0.5, output: 1.5 },
          },
          {
            id: 'free/model-ads',
            label: 'Ads Model',
            limits: { context: 128_000, output: 8_000 },
            efforts: [],
            pricing: { input: 0, output: 0 },
          },
        ],
      });
    }) as typeof fetch;

    const provider = new CapyProvider(config());
    await provider.refreshModels();
    const models = provider.listModels();

    expect(seenUrls).toEqual([`${CAPY_API_BASE_URL}/models`]);
    expect(models.map((m) => m.id)).toEqual(['live/model-1']);
    expect(models[0]).toMatchObject({
      contextWindow: 256_000,
      maxOutputTokens: 16_000,
      canReason: true,
      reasoningLevels: ['low', 'high'],
      costPerMInputTokens: 0.5,
      costPerMOutputTokens: 1.5,
    });
  });
});
