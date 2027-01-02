import { describe, expect, it, mock } from 'bun:test';
import type { ModelDef, ProviderName } from '@koryphaios/shared';
import { WebSearchTool } from '../../tools/web';
import { createCliWebSearch } from '../cli-web-search';
import type { Provider, ProviderEvent, StreamRequest } from '../types';

const input = {
  query: 'example',
  maxResults: 3,
  context: {
    sessionId: 'chat',
    workingDirectory: '/workspace',
    activeProvider: 'claude',
    activeModel: 'selected',
    activeAccountId: 'worker-profile',
  },
};
const cited: ProviderEvent = { type: 'content_delta', content: 'Source https://example.org' };
const call = { id: 'search', name: 'web_search', input: { query: input.query } };

function fixture(events: ProviderEvent[] = [cited]) {
  const catalog: ModelDef[] = ['first', 'selected'].map((id) => ({
    id,
    name: id,
    provider: 'claude',
    contextWindow: 10000,
    maxOutputTokens: 1000,
  }));
  const refreshModels = mock(() => {});
  const provider: Provider = {
    name: 'claude',
    config: { name: 'claude', disabled: false, activeAccountId: 'default-profile' },
    isAvailable: () => true,
    nativeResearchCapability: () => 'isolated-cli',
    listModels: () => catalog,
    refreshModels,
    async *streamResponse() {
      throw new Error('must use registry dispatch');
    },
  };
  const get = mock((name: ProviderName) => (name === 'claude' ? provider : undefined));
  const requests: StreamRequest[] = [];
  const registry = {
    get,
    async *executeWithRetry(request: StreamRequest, preferred?: ProviderName, fallback?: string[]) {
      expect(preferred).toBe('claude');
      expect(fallback ?? []).toEqual([]);
      requests.push(request);
      yield* events;
    },
  };
  return {
    provider,
    catalog,
    registry,
    get,
    requests,
    refreshModels,
    search: createCliWebSearch(registry),
  };
}

describe('isolated CLI web research', () => {
  it('pins the exact caller model and profile and gives the child no workspace or bridge tools', async () => {
    const { requests, search, get, refreshModels, catalog } = fixture();
    catalog[1]!.apiModelId = 'selected-slug';
    const signal = new AbortController().signal;
    const answer = await search({ ...input, context: { ...input.context, signal } });
    expect(get.mock.calls).toEqual([['claude']]);
    expect(refreshModels).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      requiredProvider: 'claude',
      model: 'selected',
      accountId: 'worker-profile',
      tools: [],
      sessionId: 'chat:web-search:claude',
      harnessRole: 'critic',
      interactionMode: 'plan',
      capabilityProfile: 'research-only',
      cacheLaneKind: 'research',
      sandbox: { allowEdits: false, allowShell: false, allowNetwork: true, allowWebSearch: true },
    });
    expect(requests[0]?.workingDirectory).toBeUndefined();
    expect(requests[0]?.signal).toBe(signal);
    expect(answer).toContain('Provider: claude\nModel: selected (selected-slug)');
    expect(answer).toContain('https://example.org');
    expect(answer).not.toContain('worker-profile');
  });

  it('does not search other CLIs or pick the first model for missing or unavailable routes', async () => {
    const { requests, search, get, provider, catalog } = fixture();
    for (const change of [
      { activeProvider: undefined },
      { activeProvider: 'codex' },
      { activeModel: undefined },
    ]) {
      expect(await search({ ...input, context: { ...input.context, ...change } })).toBeNull();
    }
    expect(get.mock.calls).toEqual([['codex']]);
    for (const change of [
      { activeProvider: 'grok' },
      { activeModel: 'retired' },
      { activeAccountId: undefined },
      { activeAccountId: ' ' },
    ]) {
      expect(await search({ ...input, context: { ...input.context, ...change } })).toBeNull();
    }
    expect(get.mock.calls).toEqual([['codex'], ['grok'], ['claude'], ['claude'], ['claude']]);
    provider.config.selectedModels = ['first'];
    expect(await search(input)).toBeNull();
    provider.config.selectedModels = [];
    catalog[1]!.accountId = 'different-account';
    expect(await search(input)).toBeNull();
    delete catalog[1]!.accountId;
    provider.isAvailable = () => false;
    expect(await search(input)).toBeNull();
    expect(requests).toHaveLength(0);
  });

  it('accepts a default CLI login only while both sides use it', async () => {
    const { requests, search, provider } = fixture();
    delete provider.config.activeAccountId;
    expect(
      await search({ ...input, context: { ...input.context, activeAccountId: undefined } }),
    ).toContain('https://example.org');
    expect(requests[0]?.accountId).toBeUndefined();
  });

  it('checks the pinned account for low capacity and honors the local search setting', async () => {
    const { registry, requests } = fixture();
    const search = createCliWebSearch(
      registry,
      (cfg, model) => cfg?.activeAccountId === 'worker-profile' && model === 'selected',
    );
    const local = mock(async () => new Response('No results'));
    for (const mode of ['off', 'fallback'] as const) {
      const tool = new WebSearchTool(search, {
        resolveMode: () => mode,
        fetchImpl: local as unknown as typeof fetch,
      });
      const result = await tool.run(input.context, call);
      expect(result.isError).toBe(mode === 'off');
      expect(local.mock.calls.length > 0).toBe(mode === 'fallback');
    }
    expect(requests).toHaveLength(0);
  });

  it('discards uncited, failed, and wrong-account responses without trying another CLI', async () => {
    for (const events of [
      [{ type: 'content_delta', content: 'Uncited' }],
      [cited, { type: 'attempt_reset' }, { type: 'content_delta', content: 'Uncited' }],
      [cited, { type: 'error', error: 'Account removed' }],
      [cited, { type: 'usage_update', accountId: 'other' }],
    ] satisfies ProviderEvent[][]) {
      const { search, requests, get } = fixture(events);
      expect(await search(input)).toBeNull();
      expect(requests).toHaveLength(1);
      expect(get.mock.calls).toEqual([['claude']]);
    }
  });

  it('does not start either backend after cancellation', async () => {
    const { search, requests } = fixture();
    const local = mock(async () => new Response('No results'));
    const tool = new WebSearchTool(search, {
      resolveMode: () => 'fallback',
      fetchImpl: local as unknown as typeof fetch,
    });
    const result = await tool.run({ ...input.context, signal: AbortSignal.abort() }, call);
    expect(result.isError).toBe(true);
    expect(requests).toHaveLength(0);
    expect(local).not.toHaveBeenCalled();
  });
});

describe('native API capability routing', () => {
  const nativeInput = {
    ...input,
    context: {
      ...input.context,
      activeProvider: 'xai',
      activeModel: 'verified',
      activeAccountId: undefined,
    },
  };
  function apiFixture(events: ProviderEvent[], capable = true) {
    const requests: StreamRequest[] = [];
    const adapter: Provider = {
      name: 'xai',
      config: { name: 'xai' },
      isAvailable: () => true,
      nativeResearchCapability: capable
        ? (model) => (model === 'verified' ? 'native-api' : undefined)
        : undefined,
      listModels: () => [
        {
          id: 'verified',
          name: 'Verified fixture',
          provider: 'xai',
          contextWindow: 10000,
          maxOutputTokens: 1000,
        },
      ],
      async *streamResponse() {
        throw Error('registry only');
      },
    };
    const search = createCliWebSearch({
      get: (name) => (name === 'xai' ? adapter : undefined),
      async *executeWithRetry(request, preferred) {
        expect(preferred).toBe('xai');
        requests.push(request);
        yield* events;
      },
    });
    const local = mock(
      async () =>
        new Response(
          '<div class="result__body"><a class="result__a" href="https://example.net/local">Local</a><span class="result__snippet">fixture</span></div>',
        ),
    );
    return { requests, search, local, adapter };
  }
  const apiCited: ProviderEvent = {
    type: 'content_delta',
    content: 'Result with real metadata',
    nativeResearchSources: [
      'https://example.org/source',
      'https://example.org/source',
      'https://example.net/second',
    ],
  };
  it('verified callable API transport uses pinned native receipt once and never the local fallback', async () => {
    const f = apiFixture([apiCited]);
    const tool = new WebSearchTool(f.search, {
      resolveMode: () => 'fallback',
      fetchImpl: f.local as unknown as typeof fetch,
    });
    const result = await tool.run(nativeInput.context, call);
    expect(result.isError).toBe(false);
    expect(result.output).toContain('connected provider-native research');
    expect(result.output).toContain('https://example.org/source');
    expect(result.output).toContain('https://example.net/second');
    expect(result.output.match(/https:\/\/example.org\/source/g)).toHaveLength(1);
    expect(f.requests).toHaveLength(1);
    expect(f.local).not.toHaveBeenCalled();
    expect(f.requests[0]).toMatchObject({
      requiredProvider: 'xai',
      model: 'verified',
      tools: [],
      capabilityProfile: 'research-only',
      harnessRole: 'critic',
    });
  });
  it('ordinary API model names imply no capability: fallback local only and off never searches', async () => {
    const f = apiFixture([apiCited], false);
    const result = await new WebSearchTool(f.search, {
      resolveMode: () => 'fallback',
      fetchImpl: f.local as unknown as typeof fetch,
    }).run(nativeInput.context, call);
    expect(result.isError).toBe(false);
    expect(f.local).toHaveBeenCalledTimes(1);
    expect(f.requests).toHaveLength(0);
    const denied = await new WebSearchTool(f.search, {
      resolveMode: () => 'off',
      fetchImpl: f.local as unknown as typeof fetch,
    }).run(nativeInput.context, call);
    expect(denied.isError).toBe(true);
    expect(f.local).toHaveBeenCalledTimes(1);
    expect(f.requests).toHaveLength(0);
  });
  it('API prose URL alone, invalid annotations, failed or reset attempts cannot masquerade as native evidence', async () => {
    for (const events of [
      [{ type: 'content_delta', content: 'Invented link https://example.org' }],
      [
        {
          ...apiCited,
          nativeResearchSources: ['file:///tmp/file', 'https://user:secret@example.org'],
        },
      ],
      [apiCited, { type: 'attempt_reset' }, { type: 'content_delta', content: 'uncited' }],
      [apiCited, { type: 'tool_use_start', toolName: 'unexpected' }],
      [apiCited, { type: 'error', error: 'failed' }],
    ] satisfies ProviderEvent[][]) {
      const f = apiFixture(events);
      const tool = new WebSearchTool(f.search, {
        resolveMode: () => 'fallback',
        fetchImpl: f.local as unknown as typeof fetch,
      });
      const result = await tool.run(nativeInput.context, call);
      expect(result.isError).toBe(false);
      expect(f.requests).toHaveLength(1);
      expect(f.local).toHaveBeenCalledTimes(1);
      expect(result.output).not.toContain('connected provider-native research');
    }
  });
  it('on runs only local; off with a valid receipt runs only native; cancellation after normal return never falls back', async () => {
    const f = apiFixture([apiCited]);
    const on = new WebSearchTool(f.search, {
      resolveMode: () => 'on',
      fetchImpl: f.local as unknown as typeof fetch,
    });
    await on.run(nativeInput.context, call);
    expect(f.requests).toHaveLength(0);
    expect(f.local).toHaveBeenCalledTimes(1);
    const off = new WebSearchTool(f.search, {
      resolveMode: () => 'off',
      fetchImpl: f.local as unknown as typeof fetch,
    });
    expect((await off.run(nativeInput.context, call)).isError).toBe(false);
    expect(f.requests).toHaveLength(1);
    expect(f.local).toHaveBeenCalledTimes(1);
    const controller = new AbortController();
    const aborted = new WebSearchTool(
      async () => {
        controller.abort();
        return null;
      },
      { resolveMode: () => 'fallback', fetchImpl: f.local as unknown as typeof fetch },
    );
    expect(
      (await aborted.run({ ...nativeInput.context, signal: controller.signal }, call)).isError,
    ).toBe(true);
    expect(f.local).toHaveBeenCalledTimes(1);
  });
});
