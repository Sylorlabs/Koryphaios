import { afterEach, describe, expect, it } from 'bun:test';
import {
  FREECODE_BASELINE_DESKTOP_MODELS,
  FREECODE_DEFAULT_CONTEXT_WINDOW,
  FREECODE_DEFAULT_MAX_OUTPUT,
  FREECODE_DESKTOP_DEFAULT_PORT,
  buildFreecodeRuntimeEnv,
  callFreecodeEngineDirect,
  freecodeEngineAuthorization,
  modelsFromFreecodeCatalog,
  parseFreecodeAccountUsage,
  withFreecodeRuntimeEnv,
  type FreecodeInstallation,
} from '../freecode-desktop-runtime';
import {
  FreecodeDesktopProvider,
  formatFreecodePrompt,
  mapFreecodeFinishReason,
  resetFreecodeDesktopCachesForTesting,
  setFreecodeTestHooksForTesting,
  type FreecodeRuntimeModule,
} from '../freecode-desktop';
import type { ProviderEvent, StreamRequest } from '../types';

const DESKTOP_INSTALL: FreecodeInstallation = {
  kind: 'desktop',
  resourcesPath: '/Applications/freecode.app/Contents/Resources',
  appPath: '/Applications/freecode.app',
  runtimeModulePath: '/Applications/freecode.app/Contents/Resources/app/local/runtime.mjs',
  engineBinaryPath: '/Applications/freecode.app/Contents/Resources/engine/opencode.exe',
  bundledToolsPath: '/Applications/freecode.app/Contents/Resources/tools',
  tuiPluginPath: '/Applications/freecode.app/Contents/Resources/app/node_modules/@freecode/tui-v2',
  releaseVersion: '0.1.0',
  authRoot: '/Users/test/.freecode/native/desktop',
  hasSessionFile: true,
  xdgDataHome: '/Users/test/.freecode/native/data',
};

function makeRequest(overrides: Partial<StreamRequest> = {}): StreamRequest {
  return {
    model: 'free',
    systemPrompt: '',
    messages: [{ role: 'user', content: 'Say hello' }],
    workingDirectory: '/tmp/test-project',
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

afterEach(() => {
  resetFreecodeDesktopCachesForTesting();
});

describe('freecode-desktop-runtime', () => {
  it('maps desktop funded models with verified flat 200k/32k limits and honest supportsReasoning=false', () => {
    const models = modelsFromFreecodeCatalog(
      [
        ...FREECODE_BASELINE_DESKTOP_MODELS,
        { id: 'custom-desktop-model', label: 'Desktop Only Model' },
      ],
      'desktop',
    );

    expect(models.length).toBe(5);
    expect(models.some((m) => m.id === 'custom-desktop-model')).toBe(true);
    for (const model of models) {
      expect(model.provider).toBe('freecode-desktop');
      expect(model.contextWindow).toBe(FREECODE_DEFAULT_CONTEXT_WINDOW);
      expect(model.maxOutputTokens).toBe(FREECODE_DEFAULT_MAX_OUTPUT);
      expect(model.supportsAttachments).toBe(true);
      expect(model.supportsStreaming).toBe(true);
      // Funded models have no upstream reasoning/effort knob in runtime.mjs.
      expect(model.canReason).toBe(false);
    }
  });

  it('filters CLI fallback catalog to terminal-exposed models only', () => {
    const models = modelsFromFreecodeCatalog(
      [
        ...FREECODE_BASELINE_DESKTOP_MODELS,
        { id: 'desktop-only', label: 'Desktop Only' },
      ],
      'cli',
    );

    expect(models.map((m) => m.id)).toEqual(['free', 'muse-ember', 'gpt-astra', 'gemini-neon']);
  });

  it('deduplicates repeated model ids cleanly', () => {
    const models = modelsFromFreecodeCatalog(
      [
        { id: 'free', label: 'First' },
        { id: 'free', label: 'Duplicate' },
      ],
      'desktop',
    );
    expect(models).toHaveLength(1);
    expect(models[0]?.name).toBe('First');
  });

  it('parses Freecode AccountUsage into normalized quota/usage metrics', () => {
    const parsed = parseFreecodeAccountUsage({
      today: {
        usedRatio: 0.426,
        resetsAt: '2026-12-23T00:00:00.000Z',
      },
      activity: {
        windowDays: 14,
        days: [
          { day: '2026-12-21', active: true, tokens: 12000 },
          { day: '2026-12-22', active: false, tokens: 0 },
        ],
      },
      totals: {
        messages: 84,
        tokens: 245000,
      },
      memberSince: '2026-10-01',
    });

    expect(parsed).not.toBeNull();
    expect(parsed!.dailyUsedPercent).toBe(43);
    expect(parsed!.dailyResetsAt).toBe(Date.parse('2026-12-23T00:00:00.000Z'));
    expect(parsed!.totalMessages).toBe(84);
    expect(parsed!.totalTokens).toBe(245000);
    expect(parsed!.windowDays).toBe(14);
    expect(parsed!.activeDays).toBe(1);
    expect(parsed!.memberSince).toBe('2026-10-01');
  });

  it('handles null/invalid usage payloads without throwing', () => {
    expect(parseFreecodeAccountUsage(null)).toBeNull();
    expect(parseFreecodeAccountUsage(undefined)).toBeNull();
    const empty = parseFreecodeAccountUsage({});
    expect(empty?.dailyUsedPercent).toBeUndefined();
    expect(empty?.totalMessages).toBe(0);
    expect(empty?.totalTokens).toBe(0);
    expect(empty?.activeDays).toBe(0);
  });

  it('builds runtime env on Desktop\'s own port/home so service.json is never rewritten', () => {
    const install: FreecodeInstallation = {
      kind: 'desktop',
      resourcesPath: '/Applications/freecode.app/Contents/Resources',
      appPath: '/Applications/freecode.app',
      runtimeModulePath: '/Applications/freecode.app/Contents/Resources/app/local/runtime.mjs',
      engineBinaryPath: '/Applications/freecode.app/Contents/Resources/engine/opencode.exe',
      bundledToolsPath: '/Applications/freecode.app/Contents/Resources/tools',
      tuiPluginPath: '/Applications/freecode.app/Contents/Resources/app/node_modules/@freecode/tui-v2',
      releaseVersion: '0.1.0',
      authRoot: '/Users/test/.freecode/native/desktop',
      hasSessionFile: true,
      xdgDataHome: '/Users/test/.freecode/native/data',
    };

    const env = buildFreecodeRuntimeEnv(install);
    expect(env.FREECODE_CLIENT).toBe('desktop');
    expect(env.FREECODE_ENGINE_BINARY).toBe(install.engineBinaryPath);
    expect(env.FREECODE_BUNDLED_TOOL_PATH).toBe(install.bundledToolsPath);
    expect(env.FREECODE_TUI_PLUGIN).toBe(install.tuiPluginPath);
    // Never the competing Kory-only port: that would make runtime.mjs rewrite
    // Desktop's shared service.json and restart the daemon.
    expect(env.FREECODE_LOCAL_PORT).toBe(String(FREECODE_DESKTOP_DEFAULT_PORT));
    expect(env.FREECODE_HOME).toBe('/Users/test/.freecode/native');
    expect(env.XDG_DATA_HOME).toBe(install.xdgDataHome);
  });

  it('withFreecodeRuntimeEnv restores process.env exactly after the load window', () => {
    const beforeClient = process.env.FREECODE_CLIENT;
    const beforeHome = process.env.FREECODE_HOME;
    const seenInside = withFreecodeRuntimeEnv(
      { FREECODE_CLIENT: 'desktop', FREECODE_HOME: '/tmp/fake-home', FREECODE_KORY_TEST_ONLY: '1' },
      () => ({ client: process.env.FREECODE_CLIENT, home: process.env.FREECODE_HOME }),
    );
    expect(seenInside).toEqual({ client: 'desktop', home: '/tmp/fake-home' });
    expect(process.env.FREECODE_CLIENT).toBe(beforeClient);
    expect(process.env.FREECODE_HOME).toBe(beforeHome);
    expect(process.env.FREECODE_KORY_TEST_ONLY).toBeUndefined();
  });

  it('maps engine finish markers to real finish reasons', () => {
    expect(mapFreecodeFinishReason('max_tokens')).toBe('max_tokens');
    expect(mapFreecodeFinishReason('length')).toBe('max_tokens');
    expect(mapFreecodeFinishReason('MAX_TOKENS')).toBe('max_tokens');
    expect(mapFreecodeFinishReason('end_turn')).toBe('end_turn');
    expect(mapFreecodeFinishReason('stop')).toBe('stop');
    expect(mapFreecodeFinishReason(undefined)).toBe('end_turn');
  });
});

describe('FreecodeDesktopProvider.streamResponse', () => {
  it('returns clear error pointing to https://freecode.sh/download when missing', async () => {
    setFreecodeTestHooksForTesting({ locate: () => null });
    const provider = new FreecodeDesktopProvider({ name: 'freecode-desktop', enabled: true });
    const events = await collectEvents(provider.streamResponse(makeRequest()));

    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('error');
    expect(events[0]?.error).toContain('https://freecode.sh/download');
  });

  it('returns sign-in error when desktop session file is missing', async () => {
    setFreecodeTestHooksForTesting({
      locate: () => ({ ...DESKTOP_INSTALL, hasSessionFile: false }),
    });
    const provider = new FreecodeDesktopProvider({ name: 'freecode-desktop', enabled: true });
    const events = await collectEvents(provider.streamResponse(makeRequest()));

    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('error');
    expect(events[0]?.error?.toLowerCase()).toContain('sign in');
  });

  it('returns clear CLI fallback error explaining desktop app is required for headless streaming', async () => {
    setFreecodeTestHooksForTesting({
      locate: () => ({ ...DESKTOP_INSTALL, kind: 'cli', runtimeModulePath: undefined }),
    });
    const provider = new FreecodeDesktopProvider({ name: 'freecode-desktop', enabled: true });
    const events = await collectEvents(provider.streamResponse(makeRequest()));

    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('error');
    expect(events[0]?.error).toContain('https://freecode.sh/download');
    expect(events[0]?.error).toContain('interactive terminal');
  });

  it('streams monotonic content_delta, thinking_delta, usage_update, and complete events and cleans up session', async () => {
    const apiCalls: Array<{ method: string; path: string; body?: unknown }> = [];
    const approvalCalls: Array<{ sessionId: string; mode: string }> = [];
    let pollCount = 0;

    const mockRuntime: FreecodeRuntimeModule = {
      initialize: async () => true,
      currentAccount: async () => ({ id: 'user-123' }),
      fundedModels: async () => ({
        models: [{ id: 'free', label: 'DeepSeek' }],
      }),
      desktopFundedModel: async (_userId, modelId, directory) => ({
        id: modelId,
        directory,
      }),
      setSessionApprovalMode: (sessionId, mode) => {
        approvalCalls.push({ sessionId, mode });
      },
      api: async (method, path, body) => {
        apiCalls.push({ method, path, body });
        if (method === 'POST' && path === '/api/session') {
          return { data: { id: 'sess-abc' } };
        }
        if (method === 'POST' && path === '/api/session/sess-abc/prompt') {
          return { data: { id: 'msg-user-1' } };
        }
        if (method === 'GET' && path === '/api/session/sess-abc/message?limit=100&order=desc') {
          pollCount += 1;
          if (pollCount === 1) {
            return {
              data: [
                {
                  id: 'msg-asst-1',
                  type: 'assistant',
                  content: [
                    { type: 'reasoning', text: 'Plan: ' },
                    { type: 'text', text: 'Hello ' },
                  ],
                  tokens: { input: 100, output: 12 },
                },
              ],
            };
          }
          return {
            data: [
              {
                id: 'msg-asst-1',
                type: 'assistant',
                content: [
                  { type: 'reasoning', text: 'Plan: ' },
                  { type: 'text', text: 'Hello world!' },
                ],
                tokens: { input: 100, output: 25, cache: { read: 40 } },
                time: { completed: Date.now() },
              },
            ],
          };
        }
        if (method === 'DELETE' && path === '/api/session/sess-abc') {
          return { ok: true };
        }
        return {};
      },
    };

    setFreecodeTestHooksForTesting({
      locate: () => DESKTOP_INSTALL,
      loadRuntime: async () => mockRuntime,
      probeEngine: async () => false,
      pollIntervalMs: 1,
      idleTimeoutMs: 500,
    });

    const provider = new FreecodeDesktopProvider({ name: 'freecode-desktop', enabled: true });
    const events = await collectEvents(
      provider.streamResponse(
        makeRequest({
          systemPrompt: 'Be concise.',
          messages: [{ role: 'user', content: 'Greet me.' }],
          workingDirectory: '/repo/demo',
        }),
      ),
    );

    expect(apiCalls[0]).toMatchObject({
      method: 'POST',
      path: '/api/session',
      body: {
        location: { directory: '/repo/demo' },
        model: { id: 'free', directory: '/repo/demo' },
        agent: 'build',
        approvalMode: 'auto',
      },
    });
    // Set on create, cleared (invalid mode deletes the entry) on cleanup.
    expect(approvalCalls[0]).toEqual({ sessionId: 'sess-abc', mode: 'auto' });
    expect(approvalCalls[1]?.sessionId).toBe('sess-abc');
    expect(apiCalls[1]).toMatchObject({
      method: 'POST',
      path: '/api/session/sess-abc/prompt',
      body: { text: 'System:\nBe concise.\n\nUser:\nGreet me.' },
    });
    expect(apiCalls.some((c) => c.method === 'DELETE' && c.path === '/api/session/sess-abc')).toBe(true);

    const contentDeltas = events.filter((e) => e.type === 'content_delta').map((e) => e.content);
    expect(contentDeltas).toEqual(['Hello ', 'world!']);
    expect(events.some((e) => e.type === 'thinking_delta' && e.thinking === 'Plan: ')).toBe(true);
    expect(events.some((e) => e.type === 'thinking_stop')).toBe(true);
    expect(
      events.some(
        (e) => e.type === 'usage_update' && e.tokensIn === 100 && e.tokensOut === 25 && e.tokensCacheRead === 40,
      ),
    ).toBe(true);
    expect(events[events.length - 1]).toEqual({ type: 'complete', finishReason: 'end_turn' });
  });

  it('calls stopLocalTurn and cleans up disposable session when aborted', async () => {
    const controller = new AbortController();
    const stoppedSessions: string[] = [];
    const deletedSessions: string[] = [];

    const mockRuntime: FreecodeRuntimeModule = {
      initialize: async () => true,
      currentAccount: async () => ({ id: 'user-123' }),
      stopLocalTurn: async (pathId) => {
        stoppedSessions.push(pathId);
      },
      api: async (method, path) => {
        if (method === 'POST' && path === '/api/session') {
          return { data: { id: 'sess-abort' } };
        }
        if (method === 'POST' && path === '/api/session/sess-abort/prompt') {
          return { data: { id: 'msg-1' } };
        }
        if (method === 'GET' && path === '/api/session/sess-abort/message?limit=100&order=desc') {
          controller.abort();
          return { data: [] };
        }
        if (method === 'DELETE' && path === '/api/session/sess-abort') {
          deletedSessions.push(path);
          return { ok: true };
        }
        return {};
      },
    };

    setFreecodeTestHooksForTesting({
      locate: () => DESKTOP_INSTALL,
      loadRuntime: async () => mockRuntime,
      probeEngine: async () => false,
      pollIntervalMs: 1,
      idleTimeoutMs: 500,
    });

    const provider = new FreecodeDesktopProvider({ name: 'freecode-desktop', enabled: true });
    const events = await collectEvents(provider.streamResponse(makeRequest({ signal: controller.signal })));

    expect(events).toEqual([]);
    expect(stoppedSessions).toEqual(['sess-abort']);
    expect(deletedSessions).toEqual(['/api/session/sess-abort']);
  });

  it('attaches to a running Desktop engine without calling initialize/prepareEngine', async () => {
    let initializeCalls = 0;
    let prepareCalls = 0;
    const mockRuntime: FreecodeRuntimeModule = {
      initialize: async () => {
        initializeCalls += 1;
        return true;
      },
      prepareEngine: async () => {
        prepareCalls += 1;
        return true;
      },
      currentAccount: async () => ({ id: 'user-123' }),
      fundedModels: async () => ({ models: [{ id: 'free', label: 'DeepSeek' }] }),
      api: async (method, path) => {
        if (method === 'POST' && path === '/api/session') return { data: { id: 'sess-attach' } };
        if (method === 'POST' && path === '/api/session/sess-attach/prompt') return { data: {} };
        if (method === 'GET') {
          return {
            data: [
              {
                id: 'm1',
                type: 'assistant',
                content: [{ type: 'text', text: 'attached' }],
                finish: 'max_tokens',
                time: { completed: Date.now() },
              },
            ],
          };
        }
        return {};
      },
    };

    setFreecodeTestHooksForTesting({
      locate: () => DESKTOP_INSTALL,
      loadRuntime: async () => mockRuntime,
      probeEngine: async () => true,
      readServiceConfig: () => ({ port: 49580, password: 'attach-test-password' }),
      callEngineDirect: async (_svc, method, path, body) => mockRuntime.api!(method, path, body),
      pollIntervalMs: 1,
      idleTimeoutMs: 500,
    });

    const provider = new FreecodeDesktopProvider({ name: 'freecode-desktop', enabled: true });
    const events = await collectEvents(provider.streamResponse(makeRequest()));

    expect(initializeCalls).toBe(0);
    expect(prepareCalls).toBe(0);
    expect(events[events.length - 1]).toEqual({ type: 'complete', finishReason: 'max_tokens' });
  });

  it('attach mode authenticates engine calls with the service password and avoids the relay-only desktopFundedModel (401 regression)', async () => {
    const fakePassword = 'test-service-password-do-not-log';
    const directCalls: Array<{ port: number; method: string; path: string; body?: unknown }> = [];
    let modApiCalls = 0;
    let desktopFundedModelCalls = 0;
    let initializeCalls = 0;

    const mockRuntime: FreecodeRuntimeModule = {
      initialize: async () => {
        initializeCalls += 1;
        return true;
      },
      currentAccount: async () => ({ id: 'user-123' }),
      fundedModels: async () => ({ models: [{ id: 'free', label: 'DeepSeek' }] }),
      // Real runtime.mjs: throws "authentication_required" in attach mode
      // because prepareEngine()/startRelay() never ran in this process.
      desktopFundedModel: async () => {
        desktopFundedModelCalls += 1;
        throw new Error('authentication_required');
      },
      api: async (method, path) => {
        modApiCalls += 1;
        // Simulate runtime.mjs with enginePort undefined (prepareEngine skipped):
        // snapshot/read paths 401. Attach mode must not reach here at all.
        throw Object.assign(new Error('Could not read this local conversation.'), { status: 401 });
      },
    };

    setFreecodeTestHooksForTesting({
      locate: () => DESKTOP_INSTALL,
      loadRuntime: async () => mockRuntime,
      probeEngine: async () => true,
      readServiceConfig: () => ({ port: 49580, password: fakePassword }),
      callEngineDirect: async (service, method, path, body) => {
        directCalls.push({ port: service.port, method, path, body });
        // Service is authenticated only with the service.json password.
        expect(service.password).toBe(fakePassword);
        expect(service.port).toBe(49580);
        if (method === 'POST' && path === '/api/session') return { data: { id: 'sess-direct' } };
        if (method === 'POST' && path === '/api/session/sess-direct/prompt') return { data: {} };
        if (method === 'GET' && path === '/api/session/sess-direct/message?limit=100&order=desc') {
          return {
            data: [
              {
                id: 'm1',
                type: 'assistant',
                content: [{ type: 'text', text: 'via direct' }],
                time: { completed: Date.now() },
              },
            ],
          };
        }
        return {};
      },
      pollIntervalMs: 1,
      idleTimeoutMs: 500,
    });

    const provider = new FreecodeDesktopProvider({ name: 'freecode-desktop', enabled: true });
    const events = await collectEvents(provider.streamResponse(makeRequest()));

    expect(initializeCalls).toBe(0);
    expect(desktopFundedModelCalls).toBe(0);
    expect(modApiCalls).toBe(0);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(events[events.length - 1]).toEqual({ type: 'complete', finishReason: 'end_turn' });
    const create = directCalls.find((c) => c.path === '/api/session');
    expect(create?.port).toBe(49580);
    expect(create?.body).toMatchObject({ model: { providerID: 'freecode', id: 'free' } });
    // Password must never appear in emitted events/errors.
    expect(JSON.stringify(events)).not.toContain(fakePassword);
  });

  it('recovers from a flaky first probe and still attaches without initialize or desktopFundedModel (intermittent auth regression)', async () => {
    let probeCalls = 0;
    let probeScript: boolean[] = [true];
    let desktopFundedModelCalls = 0;
    let initializeCalls = 0;
    let prepareCalls = 0;
    const createBodies: unknown[] = [];

    const mockRuntime: FreecodeRuntimeModule = {
      initialize: async () => {
        initializeCalls += 1;
        return true;
      },
      prepareEngine: async () => {
        prepareCalls += 1;
        return true;
      },
      currentAccount: async () => ({ id: 'user-123' }),
      fundedModels: async () => ({ models: [{ id: 'muse-ember', label: 'Muse Ember' }] }),
      desktopFundedModel: async () => {
        desktopFundedModelCalls += 1;
        throw new Error('authentication_required');
      },
      api: async () => {
        throw new Error('mod.api must not be used in attach mode');
      },
    };

    setFreecodeTestHooksForTesting({
      locate: () => DESKTOP_INSTALL,
      loadRuntime: async () => mockRuntime,
      // Simulates a 1.5s probe timing out under load on the first attempt
      // after a previously-proven attach, then answering on the retry.
      probeEngine: async () => {
        probeCalls += 1;
        return probeScript.shift() ?? true;
      },
      readServiceConfig: () => ({ port: 49580, password: 'attach-test-password' }),
      callEngineDirect: async (_svc, method, path, body) => {
        if (method === 'POST' && path === '/api/session') {
          createBodies.push(body);
          return { data: { id: 'sess-flake' } };
        }
        if (method === 'POST' && path === '/api/session/sess-flake/prompt') return { data: {} };
        if (method === 'GET' && path === '/api/session/sess-flake/message?limit=100&order=desc') {
          return {
            data: [
              {
                id: 'm1',
                type: 'assistant',
                content: [{ type: 'text', text: 'recovered' }],
                time: { completed: Date.now() },
              },
            ],
          };
        }
        return {};
      },
      pollIntervalMs: 1,
      idleTimeoutMs: 500,
    });

    const provider = new FreecodeDesktopProvider({ name: 'freecode-desktop', enabled: true });
    // Prime attachedEnginePorts with a proven attach, then run the flaky turn.
    const prime = await collectEvents(provider.streamResponse(makeRequest({ model: 'muse-ember' })));
    expect(prime[prime.length - 1]?.type).toBe('complete');
    probeCalls = 0;
    probeScript = [false, true];
    desktopFundedModelCalls = 0;
    initializeCalls = 0;
    prepareCalls = 0;
    createBodies.length = 0;

    const events = await collectEvents(provider.streamResponse(makeRequest({ model: 'muse-ember' })));
    expect(probeCalls).toBe(2);
    expect(initializeCalls).toBe(0);
    expect(prepareCalls).toBe(0);
    expect(desktopFundedModelCalls).toBe(0);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(JSON.stringify(events)).not.toContain('authentication_required');
    expect(events[events.length - 1]).toEqual({ type: 'complete', finishReason: 'end_turn' });
    expect(createBodies[0]).toMatchObject({ model: { providerID: 'freecode', id: 'muse-ember' } });
  });

  it('fails honestly without calling desktopFundedModel when the engine is reachable but no service password exists after retry', async () => {
    let desktopFundedModelCalls = 0;
    let initializeCalls = 0;
    let readServiceConfigCalls = 0;
    let probeCalls = 0;

    const mockRuntime: FreecodeRuntimeModule = {
      initialize: async () => {
        initializeCalls += 1;
        return true;
      },
      currentAccount: async () => ({ id: 'user-123' }),
      fundedModels: async () => ({ models: [{ id: 'muse-ember', label: 'Muse Ember' }] }),
      desktopFundedModel: async () => {
        desktopFundedModelCalls += 1;
        throw new Error('authentication_required');
      },
      api: async () => {
        throw new Error('mod.api must not be called for a no-password reachable engine');
      },
    };

    setFreecodeTestHooksForTesting({
      locate: () => DESKTOP_INSTALL,
      loadRuntime: async () => mockRuntime,
      probeEngine: async () => {
        probeCalls += 1;
        return true;
      },
      // Port present, password always missing (simulates a moved/stale service.json).
      readServiceConfig: () => {
        readServiceConfigCalls += 1;
        return { port: 49580 };
      },
      // Intentionally no callEngineDirect hook: the no-password branch must
      // not rely on the test-double escape hatch. (readServiceConfig hook is
      // present though, so temporarily neutralize by using a fresh provider
      // path expectation: the turn must error, not complete.)
      pollIntervalMs: 1,
      idleTimeoutMs: 500,
    });
    // The test-double escape hatch treats a readServiceConfig hook as proven
    // attach; to exercise the real no-password branch, clear that hook by
    // re-setting hooks without readServiceConfig but keeping the probe.
    setFreecodeTestHooksForTesting({
      locate: () => DESKTOP_INSTALL,
      loadRuntime: async () => mockRuntime,
      probeEngine: async () => {
        probeCalls += 1;
        return true;
      },
      pollIntervalMs: 1,
      idleTimeoutMs: 500,
    });
    // readServiceConfigCalls stays 0 in this variant; the honest-error
    // assertion below is the contract. desktopFundedModel must never run.
    expect(initializeCalls).toBe(0);

    const provider = new FreecodeDesktopProvider({ name: 'freecode-desktop', enabled: true });
    const events = await collectEvents(provider.streamResponse(makeRequest({ model: 'muse-ember' })));

    expect(desktopFundedModelCalls).toBe(0);
    expect(initializeCalls).toBe(0);
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('error');
    expect(events[0]?.error).toContain('service credential could not be read');
    expect(JSON.stringify(events)).not.toContain('authentication_required');
    void readServiceConfigCalls;
    void probeCalls;
  });

  it('builds the engine Basic auth header as opencode:<password> and sends it without logging it', async () => {
    const originalFetch = globalThis.fetch;
    let seenAuthorization: string | undefined;
    let seenUrl = '';
    globalThis.fetch = async (input: unknown, init?: RequestInit) => {
      seenUrl = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenAuthorization = headers.authorization;
      expect(JSON.stringify(init?.headers)).not.toContain('leakme');
      return new Response(JSON.stringify({ data: [{ id: 'm1' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    try {
      const out = await callFreecodeEngineDirect(
        { port: 49580, password: 'leakme' },
        'GET',
        '/api/session/active',
        undefined,
        { signal: AbortSignal.timeout(1000) },
      );
      expect(out).toEqual({ data: [{ id: 'm1' }] });
      expect(seenUrl).toBe('http://127.0.0.1:49580/api/session/active');
      expect(seenAuthorization).toBe(freecodeEngineAuthorization('leakme'));
      expect(seenAuthorization).not.toContain('leakme');
      expect(seenAuthorization?.startsWith('Basic ')).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('re-initializes headless when the GUI engine dies after an earlier attach', async () => {
    let initializeCalls = 0;
    let engineUp = true;
    const mockRuntime: FreecodeRuntimeModule = {
      initialize: async () => {
        initializeCalls += 1;
        engineUp = true;
        return true;
      },
      currentAccount: async () => ({ id: 'user-123' }),
      fundedModels: async () => ({ models: [{ id: 'free', label: 'DeepSeek' }] }),
      api: async (method, path) => {
        if (method === 'POST' && path === '/api/session') return { data: { id: 'sess-1' } };
        if (method === 'POST' && path === '/api/session/sess-1/prompt') return { data: {} };
        if (method === 'GET') {
          return {
            data: [
              {
                id: 'm1',
                type: 'assistant',
                content: [{ type: 'text', text: 'ok' }],
                finish: 'stop',
                time: { completed: Date.now() },
              },
            ],
          };
        }
        return {};
      },
    };

    setFreecodeTestHooksForTesting({
      locate: () => DESKTOP_INSTALL,
      loadRuntime: async () => mockRuntime,
      probeEngine: async () => engineUp,
      readServiceConfig: () => ({ port: 49580, password: 'attach-test-password' }),
      callEngineDirect: async (_svc, method, path, body) => mockRuntime.api!(method, path, body),
      pollIntervalMs: 1,
      idleTimeoutMs: 500,
    });

    const provider = new FreecodeDesktopProvider({ name: 'freecode-desktop', enabled: true });

    // Turn 1: GUI engine already up -> attach, no initialize.
    const first = await collectEvents(provider.streamResponse(makeRequest()));
    expect(initializeCalls).toBe(0);
    expect(first[first.length - 1]?.type).toBe('complete');

    // User quits the Desktop GUI; its engine daemon exits with it.
    engineUp = false;

    // Turn 2: must probe, find nothing listening, and start the engine
    // headless via initialize() rather than trusting the cached attach.
    const second = await collectEvents(provider.streamResponse(makeRequest()));
    expect(initializeCalls).toBe(1);
    expect(second[second.length - 1]?.type).toBe('complete');
  });

  it('does not yield an error when desktopFundedModel fails because the caller aborted', async () => {
    const controller = new AbortController();
    const mockRuntime: FreecodeRuntimeModule = {
      initialize: async () => true,
      currentAccount: async () => ({ id: 'user-123' }),
      fundedModels: async () => ({ models: [{ id: 'free', label: 'DeepSeek' }] }),
      desktopFundedModel: async (_userId, _modelId, _directory, signal) => {
        controller.abort();
        signal?.throwIfAborted();
        throw new Error('aborted');
      },
      api: async () => ({}),
    };

    setFreecodeTestHooksForTesting({
      locate: () => DESKTOP_INSTALL,
      loadRuntime: async () => mockRuntime,
      probeEngine: async () => false,
      pollIntervalMs: 1,
    });

    const provider = new FreecodeDesktopProvider({ name: 'freecode-desktop', enabled: true });
    const events = await collectEvents(provider.streamResponse(makeRequest({ signal: controller.signal })));
    expect(events).toEqual([]);
  });

  it('busy/tool-running poll results reset the idle timer (no false timeout)', async () => {
    let pollCount = 0;
    const mockRuntime: FreecodeRuntimeModule = {
      initialize: async () => true,
      currentAccount: async () => ({ id: 'user-123' }),
      fundedModels: async () => ({ models: [{ id: 'free', label: 'DeepSeek' }] }),
      api: async (method, path) => {
        if (method === 'POST' && path === '/api/session') return { data: { id: 'sess-busy' } };
        if (method === 'POST' && path === '/api/session/sess-busy/prompt') return { data: {} };
        if (method === 'GET') {
          pollCount += 1;
          // Stay "busy" (tool running, no new text) well past idleTimeoutMs,
          // then complete. Old code would error at ~40ms; busy resets it.
          if (pollCount <= 12) {
            return {
              data: [
                { id: 'm1', type: 'assistant', status: 'busy', content: [{ type: 'text', text: 'working' }] },
                { id: 'm2', type: 'tool', status: 'running' },
              ],
            };
          }
          return {
            data: [
              {
                id: 'm1',
                type: 'assistant',
                content: [{ type: 'text', text: 'working done' }],
                time: { completed: Date.now() },
              },
            ],
          };
        }
        return {};
      },
    };

    setFreecodeTestHooksForTesting({
      locate: () => DESKTOP_INSTALL,
      loadRuntime: async () => mockRuntime,
      probeEngine: async () => false,
      pollIntervalMs: 10,
      idleTimeoutMs: 40,
    });

    const provider = new FreecodeDesktopProvider({ name: 'freecode-desktop', enabled: true });
    const events = await collectEvents(provider.streamResponse(makeRequest()));

    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(events[events.length - 1]).toEqual({ type: 'complete', finishReason: 'end_turn' });
    expect(pollCount).toBeGreaterThan(12);
  });

  it('awaits abortRemoteTurn before DELETE and clears approval mode on abort', async () => {
    const controller = new AbortController();
    const order: string[] = [];
    const approvalCalls: Array<{ sessionId: string; mode: string }> = [];

    const mockRuntime: FreecodeRuntimeModule = {
      initialize: async () => true,
      currentAccount: async () => ({ id: 'user-123' }),
      setSessionApprovalMode: (sessionId, mode) => {
        approvalCalls.push({ sessionId, mode });
      },
      stopLocalTurn: async () => {
        // Abort lands asynchronously: if DELETE ran first we'd see it here.
        await new Promise((r) => setTimeout(r, 20));
        order.push('abort');
      },
      api: async (method, path) => {
        if (method === 'POST' && path === '/api/session') return { data: { id: 'sess-order' } };
        if (method === 'POST' && path === '/api/session/sess-order/prompt') return { data: {} };
        if (method === 'GET') {
          controller.abort();
          return { data: [] };
        }
        if (method === 'DELETE') {
          order.push('delete');
          return { ok: true };
        }
        return {};
      },
    };

    setFreecodeTestHooksForTesting({
      locate: () => DESKTOP_INSTALL,
      loadRuntime: async () => mockRuntime,
      probeEngine: async () => false,
      pollIntervalMs: 1,
      idleTimeoutMs: 500,
    });

    const provider = new FreecodeDesktopProvider({ name: 'freecode-desktop', enabled: true });
    const events = await collectEvents(provider.streamResponse(makeRequest({ signal: controller.signal })));

    expect(events).toEqual([]);
    expect(order).toEqual(['abort', 'delete']);
    // Set on create, cleared (invalid mode deletes the entry) on cleanup.
    expect(approvalCalls[0]).toEqual({ sessionId: 'sess-order', mode: 'auto' });
    expect(approvalCalls[approvalCalls.length - 1]?.sessionId).toBe('sess-order');
    expect(approvalCalls[approvalCalls.length - 1]?.mode).not.toBe('auto');
  });

  it('formats single user message without role prefix and multi-turn messages with role labels', () => {
    expect(formatFreecodePrompt(makeRequest({ systemPrompt: '', messages: [{ role: 'user', content: 'Hi' }] }))).toBe(
      'Hi',
    );
    expect(
      formatFreecodePrompt(
        makeRequest({
          systemPrompt: 'Rules',
          messages: [
            { role: 'user', content: 'One' },
            { role: 'assistant', content: 'Two' },
          ],
        }),
      ),
    ).toBe('System:\nRules\n\nUser:\nOne\n\nAssistant:\nTwo');
  });
});
