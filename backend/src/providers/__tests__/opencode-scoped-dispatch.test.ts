import { describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import type { spawn } from 'node:child_process';
import type { ProviderConfig, ModelDef } from '@koryphaios/shared';
import { OpenCodeCliProvider, opencodeCatalogEnv, parseModelCatalogJson } from '../opencode-cli';
import type { StreamRequest } from '../types';
import type { OpenCodeAccountScope } from '../opencode-account-scope';
import { recordProviderModelPricing, resolvePricing } from '../../pricing';
import type { resolveCliAccountById } from '../cli-accounts';

const cfg = (id?: string) =>
  ({
    name: 'opencode',
    activeAccountId: id,
    authToken: 'synthetic-marker',
    selectedModels: [],
  }) as ProviderConfig;
const mockModel = (id: string, cost?: number) =>
  ({
    id,
    apiModelId: id,
    provider: 'opencode',
    costPerMInputTokens: cost,
    costPerMOutputTokens: cost,
    reasoningLevels: ['low'],
    outputModalities: ['text'],
  }) as ModelDef;
const account = (id: string, home = '/synthetic/' + id) =>
  ({
    id,
    provider: 'opencode',
    profileDir: home,
    configDir: home + '/.local/share/opencode',
    source: 'cli-managed',
    commandArgs: [],
  }) as NonNullable<ReturnType<typeof resolveCliAccountById>>;
const request = (accountId: string, model: string): StreamRequest => ({
  accountId,
  model,
  messages: [{ role: 'user', content: 'synthetic ping' }],
  systemPrompt: '',
  reasoningLevel: 'low',
  capabilityProfile: 'research-only',
  workingDirectory: '/synthetic/no-real-workspace',
});
type Echo = 'exact' | 'absent' | 'different' | 'reset';
function harness(echo: Echo = 'exact') {
  const accounts = new Map([
    ['a', account('a')],
    ['b', account('b')],
  ]);
  const rows = new Map<string, ModelDef[]>([
    ['a', [mockModel('vendor/neutral', 0)]],
    ['b', [mockModel('vendor/other', 3)]],
  ]);
  const catalogCalls: OpenCodeAccountScope[] = [];
  const prompts: string[] = [];
  const spawnedHomes: string[] = [];
  let fetchOverride: ((scope: OpenCodeAccountScope) => Promise<ModelDef[]>) | undefined;
  let configHook: (() => Promise<void>) | undefined;
  let usageCosts: Array<{ amount?: number; currency?: string } | undefined> = [];
  const deps = {
    resolveAccount: (_provider: string, id: string | undefined) =>
      id ? (accounts.get(id) ?? null) : null,
    findBinary: () => '/synthetic/never-executed-opencode',
    fetch: async (_bin: string, scope: OpenCodeAccountScope) => {
      catalogCalls.push(scope);
      const models = fetchOverride
        ? await fetchOverride(scope)
        : (rows.get(scope.accountId ?? '') ?? []);
      return { models, source: 'api-standalone' as const };
    },
  };
  const fakeSpawn = ((_bin: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    expect(args).toEqual(['acp']);
    spawnedHomes.push(options.env.HOME ?? '');
    let model = 'default';
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null as number | null,
      signalCode: null,
      kill: () => {
        child.exitCode = 0;
        child.emit('exit', 0, null);
        return true;
      },
    });
    const emit = (value: unknown) =>
      queueMicrotask(() => child.stdout.write(JSON.stringify(value) + '\n'));
    const answer = (id: string, result: unknown) => emit({ jsonrpc: '2.0', id, result });
    const stdin = new Writable({
      write(chunk, _encoding, callback) {
        const msg = JSON.parse(String(chunk));
        const id = msg.id;
        if (msg.method === 'initialize') answer(id, { protocolVersion: 1, agentCapabilities: {} });
        else if (msg.method === 'session/new')
          answer(id, { sessionId: 'synthetic-session', configOptions: [] });
        else if (msg.method === 'session/set_config_option') {
          if (msg.params.configId === 'model') model = msg.params.value;
          const currentValue =
            echo === 'different' || (echo === 'reset' && msg.params.configId !== 'model')
              ? 'other'
              : model;
          const response = () =>
            answer(id, { configOptions: echo === 'absent' ? [] : [{ id: 'model', currentValue }] });
          if (configHook) {
            const hook = configHook;
            configHook = undefined;
            void hook().then(response);
          } else response();
        } else if (msg.method === 'session/prompt') {
          prompts.push(model);
          for (const cost of usageCosts)
            emit({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'synthetic-session',
                update: { sessionUpdate: 'usage_update', used: 12, cost },
              },
            });
          emit({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: 'synthetic-session',
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'synthetic response' },
              },
            },
          });
          answer(id, { stopReason: 'end_turn' });
        } else if (msg.method === 'session/close') answer(id, {});
        callback();
      },
    });
    return Object.assign(child, { stdin });
  }) as unknown as typeof spawn;
  const config = cfg('a');
  const provider = new OpenCodeCliProvider(config, fakeSpawn, deps);
  return {
    provider,
    config,
    accounts,
    rows,
    catalogCalls,
    prompts,
    spawnedHomes,
    setFetch(fn: typeof fetchOverride) {
      fetchOverride = fn;
    },
    setConfigHook(fn: typeof configHook) {
      configHook = fn;
    },
    setUsageCosts(costs: typeof usageCosts) {
      usageCosts = costs;
    },
  };
}
async function collect(provider: OpenCodeCliProvider, req: StreamRequest) {
  const events = [];
  for await (const event of provider.streamResponse(req)) events.push(event);
  return events;
}
describe('OpenCode scoped catalog and actual adapter over in-memory ACP (no executable launch)', () => {
  it('switches account-specific rows, rates and environment without cache bleed', async () => {
    const h = harness();
    await h.provider.refreshModels();
    expect(h.provider.listModels().map((m) => [m.id, m.costPerMInputTokens])).toEqual([
      ['vendor/neutral', 0],
    ]);
    h.config.activeAccountId = 'b';
    await h.provider.refreshModels();
    expect(h.provider.listModels().map((m) => [m.id, m.costPerMInputTokens])).toEqual([
      ['vendor/other', 3],
    ]);
    h.config.activeAccountId = 'a';
    expect(h.provider.listModels()[0]?.id).toBe('vendor/neutral');
    expect(h.catalogCalls.map((s) => s.home)).toEqual(['/synthetic/a', '/synthetic/b']);
    const env = opencodeCatalogEnv(
      '/synthetic/opencode',
      { PATH: '/bin', XDG_CONFIG_HOME: '/wrong' },
      h.catalogCalls[0],
    );
    expect(env.HOME).toBe('/synthetic/a');
    expect(env.XDG_CONFIG_HOME).toBe(join('/synthetic/a', '.config'));
  });
  it('does not promote failed refresh or detached old generation', async () => {
    const h = harness();
    await h.provider.refreshModels();
    h.setFetch(async () => []);
    await h.provider.refreshModels(true);
    expect(h.provider.listModels()).toEqual([]);
    expect(h.provider.isModelCatalogAuthoritative()).toBe(false);
    let release!: (m: ModelDef[]) => void;
    h.setFetch(
      () =>
        new Promise((r) => {
          release = r;
        }),
    );
    const old = h.provider.refreshModels(true);
    h.setFetch(async () => [mockModel('vendor/new')]);
    await h.provider.refreshModels(true);
    release([mockModel('vendor/stale')]);
    await old;
    expect(h.provider.listModels().map((m) => m.id)).toEqual(['vendor/new']);
  });
  it('missing account or wrong selected model has zero ACP spawns', async () => {
    const h = harness();
    expect((await collect(h.provider, request('missing', 'vendor/neutral'))).at(-1)?.type).toBe(
      'error',
    );
    expect(h.catalogCalls).toEqual([]);
    expect((await collect(h.provider, request('b', 'vendor/neutral'))).at(-1)?.type).toBe('error');
    expect(h.spawnedHomes).toEqual([]);
    expect(h.prompts).toEqual([]);
  });
  it('selected scope changes during refresh fail before ACP', async () => {
    const h = harness();
    let release!: (m: ModelDef[]) => void;
    h.setFetch(
      () =>
        new Promise((r) => {
          release = r;
        }),
    );
    const running = collect(h.provider, request('a', 'vendor/neutral'));
    await Promise.resolve();
    h.accounts.set('a', account('a', '/synthetic/relocated'));
    release([mockModel('vendor/neutral')]);
    expect((await running).at(-1)?.type).toBe('error');
    expect(h.spawnedHomes).toEqual([]);
  });
  it('managed nonempty commandArgs without override refuses before catalog or ACP', async () => {
    const h = harness();
    h.accounts.set('a', { ...account('a'), commandArgs: ['--synthetic-config'] });
    expect((await collect(h.provider, request('a', 'vendor/neutral'))).at(-1)?.type).toBe('error');
    expect(h.catalogCalls).toEqual([]);
    expect(h.spawnedHomes).toEqual([]);
    expect(h.prompts).toEqual([]);
  });
  it('force-refresh during ACP configuration detaches old generation before prompt', async () => {
    const h = harness();
    h.setConfigHook(async () => {
      await h.provider.refreshModels(true);
    });
    const events = await collect(h.provider, request('a', 'vendor/neutral'));
    expect(h.catalogCalls.length).toBe(2);
    expect(h.spawnedHomes).toEqual(['/synthetic/a']);
    expect(h.prompts).toEqual([]);
    expect(events.at(-1)?.type).toBe('error');
  });
  it('same-generation failed refresh during ACP config refuses before prompt', async () => {
    const h = harness();
    h.setConfigHook(async () => {
      h.setFetch(async () => []);
      await h.provider.refreshModels();
    });
    const events = await collect(h.provider, request('a', 'vendor/neutral'));
    expect(h.catalogCalls.length).toBe(2);
    expect(h.spawnedHomes).toEqual(['/synthetic/a']);
    expect(h.prompts).toEqual([]);
    expect(events.at(-1)?.type).toBe('error');
  });
  it('exact selected scope and model yields one synthetic prompt', async () => {
    const h = harness();
    const events = await collect(h.provider, request('a', 'vendor/neutral'));
    expect(h.spawnedHomes).toEqual(['/synthetic/a']);
    expect(h.prompts).toEqual(['vendor/neutral']);
    expect(events.some((e) => e.type === 'content_delta')).toBe(true);
    expect(events.at(-1)?.type).toBe('complete');
  });
  for (const echo of ['absent', 'different', 'reset'] as const) {
    it('does not prompt if model echo is ' + echo, async () => {
      const h = harness(echo);
      const events = await collect(h.provider, request('a', 'vendor/neutral'));
      expect(h.spawnedHomes).toEqual(['/synthetic/a']);
      expect(h.prompts).toEqual([]);
      expect(events.at(-1)?.type).toBe('error');
    });
  }
  it('preserves unselected default model and missing echo compatibility', async () => {
    const h = harness('absent');
    h.config.activeAccountId = undefined;
    h.rows.set('', [mockModel('vendor/default')]);
    await h.provider.refreshModels();
    const req = { ...request('a', 'vendor/default'), accountId: undefined };
    const events = await collect(h.provider, req);
    expect(h.prompts).toEqual(['vendor/default']);
    expect(events.at(-1)?.type).toBe('complete');
  });
  it('non-USD, missing, negative and nonnumeric costs never yield USD evidence', async () => {
    const h = harness();
    h.setUsageCosts([
      { amount: 0 },
      { currency: 'EUR', amount: 0 },
      { currency: 'USD', amount: -1 },
      { currency: 'USD', amount: NaN },
    ]);
    const events = await collect(h.provider, request('a', 'vendor/neutral'));
    expect(h.prompts).toEqual(['vendor/neutral']);
    const usage = events.filter((e) => e.type === 'usage_update');
    expect(usage.length).toBe(4);
    expect(usage.every((e) => e.type === 'usage_update' && e.reportedCostUsd === undefined)).toBe(
      true,
    );
  });
  for (const [name, snapshots, expected] of [
    [
      'USD then EUR',
      [
        { currency: 'USD', amount: 2.5 },
        { currency: 'EUR', amount: 99 },
      ],
      undefined,
    ],
    ['USD then missing currency', [{ currency: 'USD', amount: 2.5 }, { amount: 0 }], undefined],
    ['USD then absent cost', [{ currency: 'USD', amount: 2.5 }, undefined], undefined],
    [
      'USD then invalid amount',
      [
        { currency: 'USD', amount: 2.5 },
        { currency: 'USD', amount: -1 },
      ],
      undefined,
    ],
    [
      'invalid then newer USD',
      [
        { currency: 'EUR', amount: 99 },
        { currency: 'USD', amount: 2.5 },
      ],
      2.5,
    ],
    ['valid USD explicit zero', [{ currency: 'USD', amount: 0 }], 0],
    ['absent', [], undefined],
  ] as Array<
    [string, Array<{ currency?: string; amount?: number } | undefined>, number | undefined]
  >) {
    it('certifies only final cumulative USD snapshot: ' + name, async () => {
      const h = harness();
      h.setUsageCosts(snapshots);
      const events = await collect(h.provider, request('a', 'vendor/neutral'));
      const usage = events.filter((e) => e.type === 'usage_update');
      const prices = usage.map((e) => (e.type === 'usage_update' ? e.reportedCostUsd : undefined));
      expect(prices.slice(0, snapshots.length)).toEqual(snapshots.map(() => undefined));
      const evidence = prices.filter((value) => value !== undefined);
      expect(evidence).toEqual(expected === undefined ? [] : [expected]);
      // The actual registry only retains defined amounts. No interim USD
      // reaches it, and V2's account-less global price lookup returns null.
      let accumulated: number | undefined;
      for (const value of prices) if (value !== undefined) accumulated = value;
      expect(accumulated).toBe(expected);
      expect(resolvePricing('opencode', 'vendor/neutral')).toBeNull();
      expect(events.at(-1)?.type).toBe('complete');
    });
  }
  it('parses partial price as unknown on missing side, not zero', () => {
    const [partial, zero] = parseModelCatalogJson(
      JSON.stringify({
        data: [
          { providerID: 'vendor', modelID: 'partial', cost: [{ input: 0 }] },
          { providerID: 'vendor', modelID: 'zero', cost: [{ input: 0, output: 0 }] },
        ],
      }),
    );
    expect(partial?.costPerMInputTokens).toBe(0);
    expect(partial?.costPerMOutputTokens).toBeUndefined();
    expect(zero?.costPerMInputTokens).toBe(0);
    expect(zero?.costPerMOutputTokens).toBe(0);
    recordProviderModelPricing('opencode', 'vendor/partial', {
      pricing: { prompt: 0, completion: 0 },
    });
    expect(resolvePricing('opencode', 'vendor/partial')).toBeNull();
    expect(resolvePricing('opencode', 'vendor/zero')).toBeNull();
  });
});
