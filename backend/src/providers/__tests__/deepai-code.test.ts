import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEEPAI_CODE_DOWNLOAD_URL,
  buildDeepAiCodeEnv,
  locateDeepAiCodeInstall,
  readDeepAiCodeCachedModels,
  type DeepAiCodeInstallation,
} from '../deepai-code-runtime';
import {
  DeepAiCodeProvider,
  deepAiEventFromLine,
  isDeepAiOwnershipBusy,
  formatDeepAiPrompt,
  resetDeepAiCodeCachesForTesting,
  setDeepAiCodeTestHooksForTesting,
  type DeepAiSpawnedProcess,
} from '../deepai-code';
import type { TerminableChildProcess } from '../terminate-child';
import type { ProviderEvent, StreamRequest } from '../types';

// Fixture matching the real `~/.deepai-code/caches/deepai.json` schema
// (verified against DeepAI Code v0.3.61's live cache): top-level object with
// `models[]` carrying slug/name/contextWindow/theosPerRequest/capabilities.
const REALISTIC_CACHE = {
  displayName: 'DeepAI',
  enabled: true,
  installed: true,
  version: '1.3.0',
  status: 'ready',
  models: [
    {
      slug: 'deepai/nemotron-3.5-lightning-free',
      name: 'Nemotron 3.5 Lightning Free',
      subProvider: 'deepai',
      contextWindow: 320000,
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: 'thinking',
            label: 'Thinking',
            type: 'select',
            options: [
              { id: 'off', label: 'Off' },
              { id: 'minimal', label: 'Minimal' },
              { id: 'low', label: 'Low' },
              { id: 'medium', label: 'Medium' },
              { id: 'high', label: 'High', isDefault: true },
            ],
          },
        ],
      },
      theosPerRequest: '0',
      isDefault: true,
    },
    {
      slug: 'deepai/glm-5.3-flash',
      name: 'GLM 5.3 Flash',
      subProvider: 'deepai',
      contextWindow: 320000,
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: 'thinking',
            label: 'Thinking',
            type: 'select',
            options: [
              { id: 'low', label: 'Low' },
              { id: 'high', label: 'High' },
            ],
          },
        ],
      },
      theosPerRequest: '0.1',
    },
    {
      slug: 'deepai/gpt-6.3-astra',
      name: 'GPT-6.3 Astra',
      subProvider: 'deepai',
      contextWindow: 320000,
      isCustom: false,
      capabilities: {
        optionDescriptors: [
          {
            id: 'thinking',
            label: 'Thinking',
            type: 'select',
            options: [
              { id: 'off', label: 'Off' },
              { id: 'minimal', label: 'Minimal' },
              { id: 'low', label: 'Low' },
              { id: 'medium', label: 'Medium' },
              { id: 'high', label: 'High', isDefault: true },
            ],
          },
        ],
      },
      theosPerRequest: '40',
    },
    {
      slug: 'deepai/no-thinking-model',
      name: 'No Thinking Model',
      subProvider: 'deepai',
      contextWindow: 128000,
      isCustom: false,
      capabilities: { optionDescriptors: [] },
      theosPerRequest: '2',
    },
  ],
};

const INSTALL: DeepAiCodeInstallation = {
  appPath: '/Applications/DeepAI Code.app',
  cliPath: '/Users/test/.deepai-code/bin/deepai',
  dataHome: '/Users/test/.deepai-code',
  cachePath: '/Users/test/.deepai-code/caches/deepai.json',
  accountPath: '/Users/test/.deepai-code/userdata/secrets/deepai-account.bin',
  hasAccountFile: true,
  releaseVersion: '0.3.61',
};

const fixtureCatalog = {
  locate: () => INSTALL,
  readModels: () =>
    ['deepai/flint-v1.1', 'deepai/nemotron-3.5-lightning-free'].map((id) => ({
      id,
      name: id,
      provider: 'deepai-code' as const,
      contextWindow: 320_000,
      maxOutputTokens: 0,
    })),
};

function makeRequest(overrides: Partial<StreamRequest> = {}): StreamRequest {
  return {
    model: 'deepai/flint-v1.1',
    systemPrompt: '',
    messages: [{ role: 'user', content: 'Say hello' }],
    workingDirectory: '/tmp/test-project',
    ...overrides,
  };
}

async function collectEvents(gen: AsyncGenerator<ProviderEvent>): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const ev of gen) events.push(ev);
  return events;
}

function fakeProcess(
  lines: string[],
  exitCode = 0,
  stderrLines: string[] = [],
): DeepAiSpawnedProcess {
  async function* stream(items: string[]): AsyncGenerator<Uint8Array> {
    for (const item of items) yield new TextEncoder().encode(item);
  }
  const child: TerminableChildProcess = {
    pid: 4242,
    exitCode: null,
    signalCode: null,
    kill: () => true,
    once: () => undefined,
  };
  return {
    stdout: stream(lines),
    stderr: stream(stderrLines),
    stdin: { write: () => undefined, end: () => undefined },
    exited: Promise.resolve(exitCode),
    child,
  };
}

const tempDirs: string[] = [];
function tempCache(contents: string | null): string {
  const dir = mkdtempSync(join(tmpdir(), 'deepai-code-test-'));
  tempDirs.push(dir);
  const path = join(dir, 'deepai.json');
  if (contents !== null) writeFileSync(path, contents);
  return path;
}

afterEach(() => {
  resetDeepAiCodeCachesForTesting();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('readDeepAiCodeCachedModels', () => {
  it('parses the real deepai.json schema: free 0-theos, paid, and thinking levels', () => {
    const models = readDeepAiCodeCachedModels(tempCache(JSON.stringify(REALISTIC_CACHE)));

    expect(models).toHaveLength(4);
    const free = models[0]!;
    expect(free.id).toBe('deepai/nemotron-3.5-lightning-free');
    expect(free.name).toBe('Nemotron 3.5 Lightning Free');
    expect(free.provider).toBe('deepai-code');
    expect(free.contextWindow).toBe(320_000);
    expect(free.maxOutputTokens).toBe(0);
    expect(free.canReason).toBe(true);
    expect(free.reasoningLevels).toEqual(['minimal', 'low', 'medium', 'high']);
    expect(free.costPerMInputTokens).toBe(0);
    expect(free.costPerMOutputTokens).toBe(0);
    expect(free.creditsLabel).toBe('Free');
    expect(free.supportsStreaming).toBe(true);

    const paid = models[2]!;
    expect(paid.id).toBe('deepai/gpt-6.3-astra');
    expect(paid.creditsLabel).toBe('40 theos/req');
    expect(paid.costPerMInputTokens).toBeUndefined();
    expect(paid.costPerMOutputTokens).toBeUndefined();

    const noThinking = models[3]!;
    expect(noThinking.canReason).toBe(false);
    expect(noThinking.reasoningLevels).toBeUndefined();
    expect(noThinking.creditsLabel).toBe('2 theos/req');
  });

  it('returns [] for a missing cache file', () => {
    expect(readDeepAiCodeCachedModels(tempCache(null))).toEqual([]);
  });

  it('returns [] for corrupt JSON and for a cache without models[]', () => {
    expect(readDeepAiCodeCachedModels(tempCache('{not json'))).toEqual([]);
    expect(readDeepAiCodeCachedModels(tempCache(JSON.stringify({ nope: true })))).toEqual([]);
  });

  it('deduplicates slugs and skips malformed entries', () => {
    const cache = {
      models: [
        { slug: 'deepai/x', name: 'X', contextWindow: 1000, theosPerRequest: '0' },
        { slug: 'deepai/x', name: 'Duplicate', contextWindow: 1000, theosPerRequest: '0' },
        { name: 'No slug', contextWindow: 1000 },
        { slug: 'deepai/y', contextWindow: 'huge', theosPerRequest: 'nonsense' },
      ],
    };
    const models = readDeepAiCodeCachedModels(tempCache(JSON.stringify(cache)));
    expect(models.map((m) => m.id)).toEqual(['deepai/x', 'deepai/y']);
    expect(models[1]?.contextWindow).toBe(0);
    expect(models[1]?.creditsLabel).toBeUndefined();
  });
});

describe('locateDeepAiCodeInstall', () => {
  it('finds the real install shape on this machine when present (existence-only account check)', () => {
    const install = locateDeepAiCodeInstall();
    if (!install) return; // not installed on this host — nothing to assert
    expect(install.dataHome.endsWith('.deepai-code')).toBe(true);
    expect(install.cachePath.endsWith(join('caches', 'deepai.json'))).toBe(true);
    expect(install.accountPath.endsWith(join('secrets', 'deepai-account.bin'))).toBe(true);
    expect(typeof install.hasAccountFile).toBe('boolean');
    expect(Boolean(install.appPath) || Boolean(install.cliPath)).toBe(true);
  });

  it('builds a safe minimal env (allowlist + T3CODE_HOME, no secrets)', () => {
    const fakeHome = join('Users', 'test');
    const env = buildDeepAiCodeEnv(
      { PATH: '/usr/bin', HOME: fakeHome, DEEPAI_CODE_API_KEY: 'nope', OPENAI_API_KEY: 'nope' },
      join(fakeHome, '.deepai-code'),
    );
    expect(env.T3CODE_HOME).toBe(join(fakeHome, '.deepai-code'));
    expect(env.PATH).toContain(join(fakeHome, '.deepai-code', 'bin'));
    expect(env.DEEPAI_CODE_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
  });

  it('points the download URL at the verified official installer host', () => {
    expect(DEEPAI_CODE_DOWNLOAD_URL).toBe(
      'https://deepai.org/download/deepai-code/mac-apple-silicon',
    );
  });
});

describe('DeepAiCodeProvider', () => {
  it('isAvailable requires an install with a CLI shim', () => {
    setDeepAiCodeTestHooksForTesting({ locate: () => INSTALL });
    expect(new DeepAiCodeProvider({ name: 'deepai-code', disabled: false }).isAvailable()).toBe(
      true,
    );

    setDeepAiCodeTestHooksForTesting({ locate: () => ({ ...INSTALL, cliPath: undefined }) });
    expect(new DeepAiCodeProvider({ name: 'deepai-code', disabled: false }).isAvailable()).toBe(
      false,
    );

    setDeepAiCodeTestHooksForTesting({ locate: () => null });
    expect(new DeepAiCodeProvider({ name: 'deepai-code', disabled: false }).isAvailable()).toBe(
      false,
    );
  });

  it('listModels reads the live cached catalog and negative-caches failures', () => {
    let reads = 0;
    setDeepAiCodeTestHooksForTesting({
      locate: () => INSTALL,
      readModels: () => {
        reads += 1;
        return [];
      },
    });
    const provider = new DeepAiCodeProvider({ name: 'deepai-code', disabled: false });
    expect(provider.listModels()).toEqual([]);
    expect(provider.listModels()).toEqual([]);
    expect(reads).toBe(1); // failure backoff: getStatus() must not storm disk
  });

  it('errors with the download URL when DeepAI Code is not installed', async () => {
    setDeepAiCodeTestHooksForTesting({ locate: () => null });
    const provider = new DeepAiCodeProvider({ name: 'deepai-code', disabled: false });
    const events = await collectEvents(provider.streamResponse(makeRequest()));
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('error');
    expect(events[0]?.error).toContain(DEEPAI_CODE_DOWNLOAD_URL);
  });

  it('errors with sign-in copy when the account file is absent (existence only)', async () => {
    setDeepAiCodeTestHooksForTesting({
      ...fixtureCatalog,
      locate: () => ({ ...INSTALL, hasAccountFile: false }),
    });
    const provider = new DeepAiCodeProvider({ name: 'deepai-code', disabled: false });
    expect(provider.isAvailable()).toBe(false);
    expect(provider.listModels()).toEqual([]);
    const events = await collectEvents(provider.streamResponse(makeRequest()));
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('error');
    expect(events[0]?.error?.toLowerCase()).toContain('sign in');
  });

  it('revokes stale models on ordinary refresh and rechecks at launch', async () => {
    let models = fixtureCatalog.readModels();
    let spawns = 0;
    setDeepAiCodeTestHooksForTesting({
      ...fixtureCatalog,
      readModels: () => models,
      spawn: () => {
        spawns++;
        return fakeProcess([]);
      },
    });
    const provider = new DeepAiCodeProvider({ name: 'deepai-code', disabled: false });
    expect(provider.listModels()).toHaveLength(2);
    models = [];
    provider.refreshModels();
    expect(provider.listModels()).toEqual([]);
    expect(provider.isModelCatalogAuthoritative()).toBe(true);
    models = fixtureCatalog.readModels();
    provider.refreshModels();
    expect(provider.listModels()).toHaveLength(2);
    models = models.slice(1);
    for (const model of ['', 'deepai-code/', 'deepai/flint-v1.1']) {
      const events = await collectEvents(provider.streamResponse(makeRequest({ model })));
      expect(events).toEqual([expect.objectContaining({ type: 'error', errorTransient: false })]);
    }
    expect(spawns).toBe(0);
    expect(provider.listModels()).toEqual(models);
  });

  it('never sends a named account to the single-login shim', async () => {
    let spawns = 0;
    setDeepAiCodeTestHooksForTesting({
      ...fixtureCatalog,
      spawn: () => {
        spawns++;
        return fakeProcess([]);
      },
    });
    for (const activeAccountId of ['missing', undefined]) {
      const provider = new DeepAiCodeProvider({
        name: 'deepai-code',
        disabled: false,
        activeAccountId,
      });
      const accountId = activeAccountId ? undefined : 'missing';
      const events = await collectEvents(provider.streamResponse(makeRequest({ accountId })));
      expect(events).toEqual([expect.objectContaining({ type: 'error', errorTransient: false })]);
    }
    expect(spawns).toBe(0);
  });

  it('stops a substituted model before forwarding any text or successful completion', async () => {
    let stops = 0;
    setDeepAiCodeTestHooksForTesting({
      ...fixtureCatalog,
      spawn: () =>
        fakeProcess([
          '{"type":"start","model":"another/deepai/flint-v1.1"}\n' +
            '{"type":"message_delta","text":"wrong"}\n{"type":"result","status":"completed"}\n',
        ]),
      terminate: async () => {
        stops++;
      },
    });
    const provider = new DeepAiCodeProvider({ name: 'deepai-code', disabled: false });
    const events = await collectEvents(provider.streamResponse(makeRequest()));
    expect(events).toEqual([expect.objectContaining({ type: 'error', errorTransient: false })]);
    expect(events[0]?.error).toContain('different model');
    expect(stops).toBe(1);
  });

  it('spawns `deepai chat -p --output-format stream-json --model --mode` and parses thinking/content/usage/complete', async () => {
    const seen: { cliPath?: string; args?: string[]; prompt?: string } = {};
    setDeepAiCodeTestHooksForTesting({
      ...fixtureCatalog,
      spawn: (cliPath, args) => {
        seen.cliPath = cliPath;
        seen.args = args;
        const proc = fakeProcess([
          '{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"Planning "}}\n',
          '{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"the reply"}}\n',
          '{"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello "}}\n',
          '{"type":"content_block_delta","delta":{"type":"text_delta","text":"world"}}\n',
          '{"type":"message_delta","usage":{"input_tokens":1200,"output_tokens":42}}\n',
          '{"type":"result","subtype":"success"}\n',
        ]);
        proc.stdin!.write = (text) => {
          seen.prompt = text;
        };
        return proc;
      },
    });
    const provider = new DeepAiCodeProvider({ name: 'deepai-code', disabled: false });
    const events = await collectEvents(provider.streamResponse(makeRequest()));

    expect(seen.prompt).toBe('Say hello');
    expect(seen.cliPath).toBe(INSTALL.cliPath);
    expect(seen.args).toEqual([
      'chat',
      '-p',
      'Follow the instructions on stdin.',
      '--output-format',
      'stream-json',
      '--model',
      'deepai/flint-v1.1',
      '--mode',
      'ask',
    ]);
    expect(events.map((e) => e.type)).toEqual([
      'thinking_delta',
      'thinking_delta',
      'thinking_stop',
      'content_delta',
      'content_delta',
      'usage_update',
      'complete',
    ]);
    const usage = events.find((e) => e.type === 'usage_update')!;
    expect(usage.tokensIn).toBe(1200);
    expect(usage.tokensOut).toBe(42);
    expect(events.at(-1)?.finishReason).toBe('end_turn');
  });

  it('parses flat thinking_delta/content_delta/usage_update/complete lines', () => {
    const state = { thinkingOpen: false };
    const out: ProviderEvent[] = [];
    for (const line of [
      '{"type":"thinking_delta","thinking":"hmm"}',
      '{"type":"content_delta","content":"answer"}',
      '{"type":"usage_update","tokensIn":10,"tokensOut":5}',
      '{"type":"complete"}',
      'not json at all',
      '{"type":"system","subtype":"init"}',
    ]) {
      out.push(...deepAiEventFromLine(line, state));
    }
    expect(out.map((e) => e.type)).toEqual([
      'thinking_delta',
      'thinking_stop',
      'content_delta',
      'usage_update',
      'complete',
    ]);
  });

  it('turns a non-zero exit into an error carrying stderr detail (not transient for usage exit 2)', async () => {
    setDeepAiCodeTestHooksForTesting({
      ...fixtureCatalog,
      spawn: () =>
        fakeProcess(['{"type":"content_delta","content":"partial"}\n'], 2, ['bad model slug']),
    });
    const provider = new DeepAiCodeProvider({ name: 'deepai-code', disabled: false });
    const events = await collectEvents(provider.streamResponse(makeRequest()));
    expect(events.at(-1)?.type).toBe('error');
    expect(events.at(-1)?.error).toContain('code 2');
    expect(events.at(-1)?.error).toContain('bad model slug');
    expect(events.at(-1)?.errorTransient).toBe(false);
  });

  it('completes cleanly on exit 0 with no terminal event', async () => {
    setDeepAiCodeTestHooksForTesting({
      ...fixtureCatalog,
      spawn: () => fakeProcess(['{"type":"content_delta","content":"done"}\n'], 0),
    });
    const provider = new DeepAiCodeProvider({ name: 'deepai-code', disabled: false });
    const events = await collectEvents(provider.streamResponse(makeRequest()));
    expect(events.map((e) => e.type)).toEqual(['content_delta', 'complete']);
  });

  it('aborts via terminate hook on request.signal abort', async () => {
    const terminated: TerminableChildProcess[] = [];
    let releaseStdout: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseStdout = resolve;
    });
    const hangingStdout = (async function* () {
      yield new TextEncoder().encode('{"type":"content_delta","content":"partial"}\n');
      await gate;
      yield new TextEncoder().encode('{"type":"content_delta","content":"late"}\n');
    })();
    const child: TerminableChildProcess = {
      pid: 777,
      exitCode: null,
      signalCode: null,
      kill: () => true,
      once: () => undefined,
    };

    setDeepAiCodeTestHooksForTesting({
      ...fixtureCatalog,
      terminate: async (c) => {
        terminated.push(c);
        releaseStdout();
      },
      spawn: () => ({
        stdout: hangingStdout,
        stderr: null,
        stdin: null,
        exited: Promise.resolve(0),
        child,
      }),
    });

    const controller = new AbortController();
    const provider = new DeepAiCodeProvider({ name: 'deepai-code', disabled: false });
    const gen = provider.streamResponse(makeRequest({ signal: controller.signal }));
    const first = await gen.next();
    expect(first.value?.type).toBe('content_delta');

    controller.abort();
    const events: ProviderEvent[] = [];
    for await (const ev of gen) events.push(ev);

    expect(terminated).toEqual([child]);
    expect(events.some((e) => e.type === 'error' || e.type === 'complete')).toBe(false);
  });

  // Real captured fixture (live 2026-12-24, ids scrubbed): the actual
  // `stream-json` vocabulary — start / tool_start / tool_end /
  // message_delta{text} / result{status,usage{inputTokens,outputTokens}}.
  const LIVE_LINES = [
    '{"type":"start","threadId":null,"model":"deepai/deepai/nemotron-3.5-lightning-free","mode":"ask"}\n',
    '{"type":"tool_start","id":"turn-item:scrubbed","tool":"command_execution","subject":"Preparing workspace"}\n',
    '{"type":"tool_end","id":"turn-item:scrubbed","tool":"command_execution","subject":"Preparing workspace","status":"completed","exitCode":0}\n',
    '{"type":"message_delta","messageId":"message:scrubbed","text":"OK"}\n',
    '{"type":"result","status":"completed","exitCode":0,"result":"OK","threadId":"scrubbed-thread","usage":{"inputTokens":26849,"outputTokens":2}}\n',
  ];

  it('parses the REAL live stream-json fixture (message_delta text + result usage)', async () => {
    setDeepAiCodeTestHooksForTesting({
      ...fixtureCatalog,
      spawn: () => fakeProcess(LIVE_LINES),
    });
    const provider = new DeepAiCodeProvider({ name: 'deepai-code', disabled: false });
    const events = await collectEvents(
      provider.streamResponse(makeRequest({ model: 'deepai/nemotron-3.5-lightning-free' })),
    );
    expect(events.map((e) => e.type)).toEqual(['content_delta', 'usage_update', 'complete']);
    expect(events[0]).toMatchObject({ content: 'OK' });
    expect(events[1]?.tokensIn).toBe(26849);
    expect(events[1]?.tokensOut).toBe(2);
  });

  it('keeps the deepai/ model prefix (CLI rejects bare slugs with exit 2)', async () => {
    let seenArgs: string[] = [];
    setDeepAiCodeTestHooksForTesting({
      ...fixtureCatalog,
      spawn: (_p, args) => {
        seenArgs = args;
        return fakeProcess(LIVE_LINES);
      },
    });
    const provider = new DeepAiCodeProvider({ name: 'deepai-code', disabled: false });
    await collectEvents(
      provider.streamResponse(makeRequest({ model: 'deepai/nemotron-3.5-lightning-free' })),
    );
    expect(seenArgs).toContain('deepai/nemotron-3.5-lightning-free');
  });

  it('ends stdin immediately (CLI reads stdin to EOF before emitting anything)', async () => {
    let stdinEnded = false;
    setDeepAiCodeTestHooksForTesting({
      ...fixtureCatalog,
      spawn: () => {
        const proc = fakeProcess(LIVE_LINES);
        proc.stdin = {
          write: () => undefined,
          end: () => {
            stdinEnded = true;
          },
        };
        return proc;
      },
    });
    const provider = new DeepAiCodeProvider({ name: 'deepai-code', disabled: false });
    await collectEvents(
      provider.streamResponse(makeRequest({ model: 'deepai/nemotron-3.5-lightning-free' })),
    );
    expect(stdinEnded).toBe(true);
  });

  it('maps a real result status=usage error line to an error event', async () => {
    setDeepAiCodeTestHooksForTesting({
      ...fixtureCatalog,
      spawn: () =>
        fakeProcess(
          [
            '{"type":"result","status":"usage","exitCode":2,"result":"","threadId":null,"error":"No model X is ready."}\n',
          ],
          2,
        ),
    });
    const provider = new DeepAiCodeProvider({ name: 'deepai-code', disabled: false });
    const events = await collectEvents(provider.streamResponse(makeRequest()));
    expect(events.at(-1)?.type).toBe('error');
    expect(events.at(-1)?.error).toContain('No model X is ready');
  });

  it('stall timeout: start/tool lines then silence (wedged server) still errors and terminates', async () => {
    const terminated: TerminableChildProcess[] = [];
    const child: TerminableChildProcess = {
      pid: 999,
      exitCode: null,
      signalCode: null,
      kill: () => true,
      once: () => undefined,
    };
    const wedgedStdout = (async function* () {
      yield new TextEncoder().encode(
        '{"type":"start","threadId":null,"model":"deepai/deepai/flint-v1.1","mode":"ask"}\n{"type":"tool_start","id":"t","tool":"command_execution","subject":"Preparing workspace"}\n',
      );
      await new Promise(() => undefined);
      yield new TextEncoder().encode('{"type":"message_delta","messageId":"m","text":"late"}\n');
    })();
    setDeepAiCodeTestHooksForTesting({
      ...fixtureCatalog,
      firstOutputTimeoutMs: 80,
      terminate: async (c) => {
        terminated.push(c);
      },
      spawn: () => ({
        stdout: wedgedStdout,
        stderr: null,
        stdin: null,
        exited: new Promise(() => undefined),
        child,
      }),
    });
    const provider = new DeepAiCodeProvider({ name: 'deepai-code', disabled: false });
    const events = await collectEvents(provider.streamResponse(makeRequest()));
    expect(events.at(-1)?.type).toBe('error');
    expect(events.at(-1)?.error).toContain('stalled');
    expect(events.at(-1)?.errorTransient).toBe(true);
    expect(terminated).toEqual([child]);
  });

  it('first-output timeout yields a clear error and terminates the child (never hangs forever)', async () => {
    const terminated: TerminableChildProcess[] = [];
    const child: TerminableChildProcess = {
      pid: 888,
      exitCode: null,
      signalCode: null,
      kill: () => true,
      once: () => undefined,
    };
    const neverStdout = (async function* () {
      await new Promise(() => undefined);
      yield new TextEncoder().encode('late\n');
    })();
    setDeepAiCodeTestHooksForTesting({
      ...fixtureCatalog,
      firstOutputTimeoutMs: 50,
      terminate: async (c) => {
        terminated.push(c);
      },
      spawn: () => ({
        stdout: neverStdout,
        stderr: null,
        stdin: null,
        exited: new Promise(() => undefined),
        child,
      }),
    });
    const provider = new DeepAiCodeProvider({ name: 'deepai-code', disabled: false });
    const events = await collectEvents(provider.streamResponse(makeRequest()));
    expect(events.at(-1)?.type).toBe('error');
    expect(events.at(-1)?.error).toContain('stalled');
    expect(events.at(-1)?.errorTransient).toBe(true);
    expect(terminated).toEqual([child]);
  });

  it('drip-feed stall: keepalive bytes just under the deadline still times out (watchdog is not re-armed past a fired deadline)', async () => {
    const terminated: TerminableChildProcess[] = [];
    const child: TerminableChildProcess = {
      pid: 321,
      exitCode: null,
      signalCode: null,
      kill: () => true,
      once: () => undefined,
    };
    // Partial line (no newline) every 40ms with a 100ms deadline: each chunk
    // re-arms the watchdog, so only the no-rearm-after-fire guard makes this
    // terminate. Without it the turn would hang forever.
    const drip = (async function* () {
      for (;;) {
        yield new TextEncoder().encode('{"type":"start"');
        await new Promise((r) => setTimeout(r, 40));
      }
    })();
    setDeepAiCodeTestHooksForTesting({
      ...fixtureCatalog,
      firstOutputTimeoutMs: 100,
      terminate: async (c) => {
        terminated.push(c);
      },
      spawn: () => ({
        stdout: drip,
        stderr: null,
        stdin: null,
        exited: new Promise(() => undefined),
        child,
      }),
    });
    const started = Date.now();
    const provider = new DeepAiCodeProvider({ name: 'deepai-code', disabled: false });
    const events = await collectEvents(provider.streamResponse(makeRequest()));
    expect(Date.now() - started).toBeLessThan(3000);
    expect(events.at(-1)?.type).toBe('error');
    expect(events.at(-1)?.error).toContain('stalled');
    expect(terminated).toEqual([child]);
  });

  it('stdout closed but child never exits: bounded post-stream wait terminates and errors instead of hanging', async () => {
    const terminated: TerminableChildProcess[] = [];
    const child: TerminableChildProcess = {
      pid: 654,
      exitCode: null,
      signalCode: null,
      kill: () => true,
      once: () => undefined,
    };
    const proc = fakeProcess(['{"type":"message_delta","messageId":"m","text":"hi"}\n'], 0);
    proc.exited = new Promise(() => undefined); // stdout ends, process lingers
    setDeepAiCodeTestHooksForTesting({
      ...fixtureCatalog,
      firstOutputTimeoutMs: 120,
      terminate: async (c) => {
        terminated.push(c);
      },
      spawn: () => proc,
    });
    void child;
    const started = Date.now();
    const provider = new DeepAiCodeProvider({ name: 'deepai-code', disabled: false });
    const events = await collectEvents(provider.streamResponse(makeRequest()));
    expect(Date.now() - started).toBeLessThan(3000);
    // The terminal guard compares against the fake child through the hook.
    expect(terminated.length).toBeGreaterThanOrEqual(1);
    expect(events.at(-1)?.type).toBe('error');
    expect(events.at(-1)?.error).toContain('code -1');
  });

  it('chunk boundary mid-line and heavy stderr still complete the turn (no backpressure deadlock)', async () => {
    const lines = [
      '{"type":"message_delta","messageId":"m","text":"Hello, "}\n',
      '{"type":"message_delta","messageId":"m","text":"world"}\n',
      '{"type":"result","status":"completed","exitCode":0,"usage":{"inputTokens":5,"outputTokens":2}}\n',
    ];
    // Split every line in the middle of a JSON token.
    const splitChunks = lines.flatMap((line) => [line.slice(0, 17), line.slice(17)]);
    // 2MB of stderr before stdout: a non-drained stderr pipe would block the
    // child on write and deadlock the turn. The provider drains it.
    const heavyStderr = Array.from(
      { length: 2000 },
      (_v, i) => `stderr filler line ${i} ${'x'.repeat(900)}\n`,
    );
    setDeepAiCodeTestHooksForTesting({
      ...fixtureCatalog,
      spawn: () => fakeProcess(splitChunks, 0, heavyStderr),
    });
    const provider = new DeepAiCodeProvider({ name: 'deepai-code', disabled: false });
    const events = await collectEvents(provider.streamResponse(makeRequest()));
    expect(
      events
        .filter((e) => e.type === 'content_delta')
        .map((e) => e.content)
        .join(''),
    ).toBe('Hello, world');
    expect(events.at(-1)?.type).toBe('complete');
  });

  it('formats multi-turn prompts with role sections; single user message stays bare', () => {
    expect(formatDeepAiPrompt(makeRequest())).toBe('Say hello');
    const multi = formatDeepAiPrompt(
      makeRequest({
        systemPrompt: 'Be terse.',
        messages: [
          { role: 'user', content: 'Hi' },
          { role: 'assistant', content: 'Hello' },
        ],
      }),
    );
    expect(multi).toContain('System:\nBe terse.');
    expect(multi).toContain('User:\nHi');
    expect(multi).toContain('Assistant:\nHello');
  });

  it('strips orphaned foreign tool_result blocks but preserves valid pairs and normal turns', () => {
    const prompt = formatDeepAiPrompt(
      makeRequest({
        messages: [
          { role: 'user', content: 'Read the file' },
          {
            role: 'assistant',
            content: [
              { type: 'tool_use', toolCallId: 'kept-call', toolName: 'read', toolInput: {} },
              { type: 'text', text: 'Let me check' },
            ],
            producerProvider: 'deepai-code',
          },
          {
            role: 'user',
            content: [
              { type: 'tool_result', toolCallId: 'kept-call', toolOutput: 'valid-result-output' },
              {
                type: 'tool_result',
                toolCallId: 'orphaned-foreign-call',
                toolOutput: 'stale-foreign-output',
              },
              { type: 'text', text: 'continue please' },
            ],
            producerProvider: 'openai',
          },
          {
            role: 'assistant',
            content: 'done',
            producerProvider: 'openai',
            reasoningContent: 'SECRET-FOREIGN-THOUGHT',
          },
          { role: 'user', content: 'next ask' },
        ],
      }),
    );
    expect(prompt).toContain('Read the file');
    expect(prompt).toContain('Let me check');
    expect(prompt).toContain('valid-result-output');
    expect(prompt).toContain('continue please');
    expect(prompt).toContain('done');
    expect(prompt).toContain('next ask');
    expect(prompt).not.toContain('stale-foreign-output');
    expect(prompt).not.toContain('SECRET-FOREIGN-THOUGHT');
  });

  it('isDeepAiOwnershipBusy recognises the real lease-loss strings only', () => {
    expect(isDeepAiOwnershipBusy('DEEPAI_STARTUP_FAILURE:ownership_busy')).toBe(true);
    expect(
      isDeepAiOwnershipBusy('HostOwnershipBusyError: Another process owns this data directory.'),
    ).toBe(true);
    expect(isDeepAiOwnershipBusy('DeepAI worker unavailable')).toBe(true);
    expect(isDeepAiOwnershipBusy('bad model slug')).toBe(false);
    expect(isDeepAiOwnershipBusy('')).toBe(false);
    expect(isDeepAiOwnershipBusy(undefined)).toBe(false);
  });

  it('retries once when the first attempt loses the ownership lease before any output', async () => {
    let spawns = 0;
    setDeepAiCodeTestHooksForTesting({
      ...fixtureCatalog,
      retryDelayMs: 0,
      spawn: () => {
        spawns += 1;
        if (spawns === 1) {
          return fakeProcess([], 1, [
            'DEEPAI_STARTUP_FAILURE:ownership_busy HostOwnershipBusyError: Another process owns this data directory.',
          ]);
        }
        return fakeProcess([
          '{"type":"result","status":"completed","exitCode":0,"result":"OK","usage":{"inputTokens":10,"outputTokens":2}}\n',
        ]);
      },
    });
    const provider = new DeepAiCodeProvider({ name: 'deepai-code', disabled: false });
    const events = await collectEvents(provider.streamResponse(makeRequest()));
    expect(spawns).toBe(2);
    expect(events.map((e) => e.type)).toEqual(['usage_update', 'complete']);
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('rechecks the login before retrying an ownership loss', async () => {
    let spawns = 0;
    setDeepAiCodeTestHooksForTesting({
      ...fixtureCatalog,
      locate: () => ({ ...INSTALL, hasAccountFile: spawns === 0 }),
      retryDelayMs: 0,
      spawn: () => {
        spawns++;
        return fakeProcess([], 1, ['ownership_busy']);
      },
    });
    const provider = new DeepAiCodeProvider({ name: 'deepai-code', disabled: false });
    const events = await collectEvents(provider.streamResponse(makeRequest()));
    expect(spawns).toBe(1);
    expect(events).toEqual([expect.objectContaining({ type: 'error', errorTransient: false })]);
    expect(provider.listModels()).toEqual([]);
  });

  it('does not retry a non-transient failure or a failure after usable output', async () => {
    let spawns = 0;
    setDeepAiCodeTestHooksForTesting({
      ...fixtureCatalog,
      retryDelayMs: 0,
      spawn: () => {
        spawns += 1;
        return fakeProcess(['{"type":"content_delta","content":"partial"}\n'], 1, [
          'ownership_busy',
        ]);
      },
    });
    const provider = new DeepAiCodeProvider({ name: 'deepai-code', disabled: false });
    const events = await collectEvents(provider.streamResponse(makeRequest()));
    expect(spawns).toBe(1);
    expect(events.at(-1)?.type).toBe('error');
  });

  it('serializes concurrent turns (single-owner data directory)', async () => {
    // Without the single-flight queue both spawns would overlap and the CLI
    // would report ownership_busy for the loser.
    let active = 0;
    let maxActive = 0;
    let releaseFirst: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    setDeepAiCodeTestHooksForTesting({
      ...fixtureCatalog,
      spawn: () => {
        calls += 1;
        const mine = calls;
        const base = fakeProcess([
          '{"type":"result","status":"completed","exitCode":0,"result":"OK"}\n',
        ]);
        const stdout = (async function* () {
          active += 1;
          maxActive = Math.max(maxActive, active);
          if (mine === 1) await gate;
          active -= 1;
          yield new TextEncoder().encode(
            '{"type":"result","status":"completed","exitCode":0,"result":"OK"}\n',
          );
        })();
        void base;
        return {
          stdout,
          stderr: null,
          stdin: null,
          exited: Promise.resolve(0),
          child: {
            pid: mine,
            exitCode: null,
            signalCode: null,
            kill: () => true,
            once: () => undefined,
          },
        };
      },
    });
    const provider = new DeepAiCodeProvider({ name: 'deepai-code', disabled: false });
    const first = collectEvents(provider.streamResponse(makeRequest()));
    const second = collectEvents(provider.streamResponse(makeRequest()));
    await new Promise((r) => setTimeout(r, 30));
    expect(maxActive).toBe(1);
    releaseFirst();
    const [a, b] = await Promise.all([first, second]);
    expect(a.at(-1)?.type).toBe('complete');
    expect(b.at(-1)?.type).toBe('complete');
    expect(maxActive).toBe(1);
  });

  it('terminates the CLI child when the consumer abandons the generator mid-turn', async () => {
    const terminated: TerminableChildProcess[] = [];
    const child: TerminableChildProcess = {
      pid: 555,
      exitCode: null,
      signalCode: null,
      kill: () => true,
      once: () => undefined,
    };
    const hanging = (async function* () {
      yield new TextEncoder().encode('{"type":"content_delta","content":"partial"}\n');
      await new Promise(() => undefined);
      yield new TextEncoder().encode('late\n');
    })();
    setDeepAiCodeTestHooksForTesting({
      ...fixtureCatalog,
      terminate: async (c) => {
        terminated.push(c);
      },
      spawn: () => ({
        stdout: hanging,
        stderr: null,
        stdin: null,
        exited: new Promise(() => undefined),
        child,
      }),
    });
    const provider = new DeepAiCodeProvider({ name: 'deepai-code', disabled: false });
    const gen = provider.streamResponse(makeRequest());
    const first = await gen.next();
    expect(first.value?.type).toBe('content_delta');
    await gen.return(undefined);
    expect(terminated).toEqual([child]);
  });
});
