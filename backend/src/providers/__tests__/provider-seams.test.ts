/**
 * Focused unit tests for the extracted registry seams: routing, registration,
 * and refresh. Each module takes a narrow host interface, so these tests drive
 * the real logic against a fake host rather than the full ProviderRegistry.
 */

import { describe, expect, it } from 'bun:test';
import type { ModelDef, ProviderConfig, ProviderName } from '@koryphaios/shared';
import type { Provider } from '../types';
import { createProviderInstance } from '../provider-factory';
import type {
  CircuitState,
  ProviderRefreshResult,
  ProviderStatusEntry,
  ProviderVerificationRecord,
  ProviderVerificationResult,
} from '../provider-registry-types';
import {
  findProviderForModel,
  getFirstAvailableRouting,
  isTrustedForRouting,
  resolveProvider,
  type ProviderRoutingHost,
} from '../provider-routing';
import {
  clearRemoteProviders,
  registerAcpAgentProvider,
  registerCustomProvider,
  registerRemoteProvider,
  removeAcpAgentProvider,
  removeCustomProvider,
  setCustomProviderIcon,
  type ProviderRegistrationHost,
} from '../provider-registration';
import {
  listModelCatalogRefreshTargets,
  refreshModelCatalog,
  refreshProviderAndVerify,
  refreshProviderInstance,
  type ProviderRefreshHost,
} from '../provider-refresh';

function def(id: string, provider: string): ModelDef {
  return {
    id,
    name: id,
    provider: provider as ModelDef['provider'],
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsStreaming: true,
  };
}

/** Minimal Provider stand-in whose model list and availability are test-controlled. */
class FakeProvider implements Provider {
  refreshImageCapabilityCatalog?: () => Promise<boolean>;
  models: ModelDef[] = [];
  available = true;
  refreshCount = 0;
  hasRefreshHook = true;

  constructor(
    readonly name: ProviderName,
    readonly config: ProviderConfig,
  ) {}

  isAvailable(): boolean {
    return this.available;
  }

  listModels(): ModelDef[] {
    return this.models;
  }

  refreshModels(): Promise<void> | undefined {
    if (!this.hasRefreshHook) return undefined;
    this.refreshCount += 1;
    return Promise.resolve();
  }
}

/* ── routing ─────────────────────────────────────────────────────────── */

function routingHost(overrides: Partial<ProviderRoutingHost> = {}): ProviderRoutingHost {
  return {
    providers: new Map(),
    providerConfigs: new Map(),
    verificationRecords: new Map(),
    customProviderIds: new Set(),
    acpAgentIds: new Set(),
    getAvailable: () => [],
    isCircuitOpen: () => false,
    findBestModel: () => undefined,
    ...overrides,
  };
}

describe('isTrustedForRouting', () => {
  it('trusts user-owned custom providers even without a verification record', () => {
    const host = routingHost({ customProviderIds: new Set(['custom:foo' as ProviderName]) });
    expect(isTrustedForRouting(host, 'custom:foo' as ProviderName)).toBe(true);
  });

  it('trusts configs flagged custom even when the id set misses them', () => {
    const host = routingHost({
      providerConfigs: new Map([['openai', { name: 'openai', custom: true } as ProviderConfig]]),
    });
    expect(isTrustedForRouting(host, 'openai')).toBe(true);
  });

  it('trusts user-registered ACP agents', () => {
    const host = routingHost({ acpAgentIds: new Set(['acp:agent' as ProviderName]) });
    expect(isTrustedForRouting(host, 'acp:agent' as ProviderName)).toBe(true);
  });

  it('trusts a verified credential but not a failed or missing record', () => {
    const records = new Map<ProviderName, ProviderVerificationRecord>([
      ['openai', { state: 'verified', checkedAt: 1, scope: 'key' }],
      ['anthropic', { state: 'failed', checkedAt: 1, scope: 'key' }],
    ]);
    const host = routingHost({ verificationRecords: records });
    expect(isTrustedForRouting(host, 'openai')).toBe(true);
    expect(isTrustedForRouting(host, 'anthropic')).toBe(false);
    expect(isTrustedForRouting(host, 'gemini')).toBe(false);
  });
});

describe('findProviderForModel', () => {
  it('returns the first available provider listing the model', () => {
    const openai = new FakeProvider('openai', { name: 'openai' } as ProviderConfig);
    openai.models = [def('gpt-5', 'openai')];
    const host = routingHost({
      providers: new Map([['openai', openai]]),
      providerConfigs: new Map([['openai', { name: 'openai' } as ProviderConfig]]),
      getAvailable: () => [openai],
    });
    expect(findProviderForModel(host, 'gpt-5')).toBe(openai);
    expect(findProviderForModel(host, 'claude-x')).toBeUndefined();
  });

  it('matches model aliases', () => {
    const p = new FakeProvider('openai', { name: 'openai' } as ProviderConfig);
    p.models = [{ ...def('gpt-5', 'openai'), aliases: ['gpt5-latest'] }];
    const host = routingHost({ getAvailable: () => [p] });
    expect(findProviderForModel(host, 'gpt5-latest')).toBe(p);
  });

  it('skips providers with an open circuit', () => {
    const p = new FakeProvider('openai', { name: 'openai' } as ProviderConfig);
    p.models = [def('gpt-5', 'openai')];
    const host = routingHost({
      getAvailable: () => [p],
      isCircuitOpen: (name) => name === 'openai',
    });
    expect(findProviderForModel(host, 'gpt-5')).toBeUndefined();
  });

  it('blocks stale selections across preferred, bare and automatic routes until reselected', () => {
    const p = new FakeProvider('openai', { name: 'openai' } as ProviderConfig);
    p.models = [def('gpt-5', 'openai')];
    const host = routingHost({
      providerConfigs: new Map([
        ['openai', { name: 'openai', selectedModels: ['other'] } as ProviderConfig],
      ]),
      getAvailable: () => [p],
    });
    host.providers.set('openai', p);
    host.findBestModel = () => ({ provider: 'openai', model: 'gpt-5' });
    expect(findProviderForModel(host, 'gpt-5')).toBeUndefined();
    expect(resolveProvider(host, 'gpt-5', 'openai')).toBeUndefined();
    expect(getFirstAvailableRouting(host)).toBeUndefined();
    expect(findProviderForModel(host, 'unlisted')).toBeUndefined();

    p.models.push({ ...def('new', 'openai'), aliases: ['alias'] });
    host.providerConfigs.get('openai')!.selectedModels = ['alias'];
    expect(findProviderForModel(host, 'new')).toBe(p);
    expect(resolveProvider(host, 'alias', 'openai')).toBe(p);
    expect(getFirstAvailableRouting(host)).toEqual({ provider: 'openai', model: 'new' });
    host.providerConfigs.get('openai')!.selectedModels = [];
    expect(getFirstAvailableRouting(host)).toEqual({ provider: 'openai', model: 'gpt-5' });
  });
});

describe('resolveProvider', () => {
  it('honors the preferred provider when it is available and circuit-closed', () => {
    const preferred = new FakeProvider('anthropic', { name: 'anthropic' } as ProviderConfig);
    const host = routingHost({
      providers: new Map([['anthropic', preferred]]),
    });
    expect(resolveProvider(host, 'unknown-model', 'anthropic')).toBe(preferred);
  });

  it('a selected provider with an open circuit never routes through another provider', () => {
    const open = new FakeProvider('anthropic', { name: 'anthropic' } as ProviderConfig);
    const fallback = new FakeProvider('openai', { name: 'openai' } as ProviderConfig);
    fallback.models = [def('unknown-model', 'openai')];
    const host = routingHost({
      providers: new Map([
        ['anthropic', open],
        ['openai', fallback],
      ]),
      providerConfigs: new Map([['openai', { name: 'openai' } as ProviderConfig]]),
      getAvailable: () => [open, fallback],
      isCircuitOpen: (name) => name === 'anthropic',
    });
    expect(resolveProvider(host, 'unknown-model', 'anthropic')).toBeUndefined();
    expect(resolveProvider(host, 'unknown-model')).toBe(fallback);
    expect(resolveProvider(host, 'unknown-model', 'codex')).toBeUndefined();
  });
});

describe('getFirstAvailableRouting', () => {
  it('returns the capability-scored pick when present', () => {
    const provider = new FakeProvider('anthropic', { name: 'anthropic' } as ProviderConfig);
    provider.models = [def('claude-opus', 'anthropic')];
    const host = routingHost({
      providers: new Map([['anthropic', provider]]),
      findBestModel: () => ({ model: 'claude-opus', provider: 'anthropic' }),
    });
    expect(getFirstAvailableRouting(host)).toEqual({
      model: 'claude-opus',
      provider: 'anthropic',
    });
  });

  it('falls back to first-match and skips vertexai / open circuits', () => {
    const vertex = new FakeProvider(
      'vertexai' as ProviderName,
      {
        name: 'vertexai',
      } as ProviderConfig,
    );
    vertex.models = [def('ve-model', 'vertexai')];
    const openai = new FakeProvider('openai', { name: 'openai' } as ProviderConfig);
    openai.models = [def('gpt-5', 'openai')];
    const host = routingHost({ getAvailable: () => [vertex, openai] });
    expect(getFirstAvailableRouting(host)).toEqual({ model: 'gpt-5', provider: 'openai' });
  });
});

/* ── registration ────────────────────────────────────────────────────── */

function registrationHost(
  overrides: Partial<ProviderRegistrationHost> = {},
): ProviderRegistrationHost & { created: ProviderConfig[] } {
  const host = {
    providerConfigs: new Map<ProviderName, ProviderConfig>(),
    providers: new Map<ProviderName, Provider>(),
    circuitStates: new Map<ProviderName, CircuitState>(),
    verificationRecords: new Map<ProviderName, ProviderVerificationRecord>(),
    customProviderIds: new Set<ProviderName>(),
    acpAgentIds: new Set<ProviderName>(),
    created: [] as ProviderConfig[],
    createProvider(name: ProviderName, config: ProviderConfig): Provider | null {
      this.created.push(config);
      return new FakeProvider(name, config);
    },
    ...overrides,
  };
  return host as ProviderRegistrationHost & { created: ProviderConfig[] };
}

describe('registerCustomProvider', () => {
  it('rejects a missing base URL', () => {
    const host = registrationHost();
    const result = registerCustomProvider(host, {
      id: 'custom:x' as ProviderName,
      label: 'X',
      baseUrl: '',
    });
    expect(result.success).toBe(false);
    expect(host.providerConfigs.size).toBe(0);
  });

  it('rejects an invalid base URL', () => {
    const host = registrationHost();
    const result = registerCustomProvider(host, {
      id: 'custom:x' as ProviderName,
      label: 'X',
      baseUrl: 'not a url',
    });
    expect(result.success).toBe(false);
  });

  it('registers the provider, marks it custom, and clears verification without a catalog hit', () => {
    const host = registrationHost();
    const result = registerCustomProvider(host, {
      id: 'custom:x' as ProviderName,
      label: 'X',
      baseUrl: 'http://localhost:1234',
      models: ['m1'],
    });
    expect(result.success).toBe(true);
    expect(host.customProviderIds.has('custom:x' as ProviderName)).toBe(true);
    expect(host.providers.has('custom:x' as ProviderName)).toBe(true);
    const config = host.providerConfigs.get('custom:x' as ProviderName)!;
    expect(config.custom).toBe(true);
    expect(config.selectedModels).toEqual(['m1']);
    expect(host.verificationRecords.has('custom:x' as ProviderName)).toBe(false);
  });

  it('stamps a detected verification record when catalogDetected', () => {
    const host = registrationHost();
    const result = registerCustomProvider(host, {
      id: 'custom:x' as ProviderName,
      label: 'X',
      baseUrl: 'http://localhost:1234',
      catalogDetected: true,
    });
    expect(result.success).toBe(true);
    const record = host.verificationRecords.get('custom:x' as ProviderName)!;
    expect(record.state).toBe('detected');
    expect(record.scope).toBe('catalog');
    const config = host.providerConfigs.get('custom:x' as ProviderName)!;
    expect(config.lastVerificationState).toBe('detected');
  });

  it('rolls back config and id when construction fails', () => {
    const host = registrationHost({
      createProvider: () => null,
    });
    const result = registerCustomProvider(host, {
      id: 'custom:x' as ProviderName,
      label: 'X',
      baseUrl: 'http://localhost:1234',
    });
    expect(result.success).toBe(false);
    expect(host.customProviderIds.size).toBe(0);
    expect(host.providerConfigs.size).toBe(0);
  });

  it('drops an unknown adapter id instead of persisting it', () => {
    const host = registrationHost();
    const result = registerCustomProvider(host, {
      id: 'custom:x' as ProviderName,
      label: 'X',
      baseUrl: 'http://localhost:1234',
      adapter: 'not-a-real-adapter',
    });
    expect(result.success).toBe(true);
    expect(host.providerConfigs.get('custom:x' as ProviderName)!.adapter).toBeUndefined();
  });
});

describe('setCustomProviderIcon', () => {
  it('rejects providers that are not registered custom', () => {
    const host = registrationHost();
    expect(setCustomProviderIcon(host, 'openai', 'icon' as never).success).toBe(false);
  });

  it('merges the icon onto the existing config', () => {
    const host = registrationHost();
    registerCustomProvider(host, {
      id: 'custom:x' as ProviderName,
      label: 'X',
      baseUrl: 'http://localhost:1234',
    });
    const result = setCustomProviderIcon(
      host,
      'custom:x' as ProviderName,
      { dataUrl: 'data:image/png;base64,x' } as ProviderConfig['customIcon'],
    );
    expect(result.success).toBe(true);
    expect(host.providerConfigs.get('custom:x' as ProviderName)!.customIcon).toEqual({
      dataUrl: 'data:image/png;base64,x',
    });
  });
});

describe('ACP agent registration', () => {
  const agentDef = {
    id: 'my-agent',
    label: 'My Agent',
    command: 'my-agent-cli',
    args: [],
    envNames: [],
    cwdPolicy: 'workspace' as const,
    permissionProfile: 'supervised' as const,
    source: 'user' as const,
    createdAt: 1,
    updatedAt: 1,
  };

  it('registers an acp:<id> provider and creates the adapter', () => {
    const host = registrationHost();
    registerAcpAgentProvider(host, agentDef as never);
    const name = 'acp:my-agent' as ProviderName;
    expect(host.acpAgentIds.has(name)).toBe(true);
    expect(host.providerConfigs.get(name)!.acpAgent).toBeDefined();
    expect(host.providers.has(name)).toBe(true);
  });

  it('removes the provider and clears all state', () => {
    const host = registrationHost();
    registerAcpAgentProvider(host, agentDef as never);
    const name = 'acp:my-agent' as ProviderName;
    host.circuitStates.set(name, { failures: 2, openedAt: 1 } as CircuitState);
    removeAcpAgentProvider(host, 'my-agent');
    expect(host.acpAgentIds.size).toBe(0);
    expect(host.providerConfigs.size).toBe(0);
    expect(host.providers.size).toBe(0);
    expect(host.circuitStates.size).toBe(0);
  });
});

describe('remote providers', () => {
  it('registers a remote provider and clears only remote- ids on clear', () => {
    const host = registrationHost();
    registerCustomProvider(host, {
      id: 'custom:mine' as ProviderName,
      label: 'Mine',
      baseUrl: 'http://localhost:1234',
    });
    const remote = new FakeProvider(
      'remote-box' as ProviderName,
      {
        name: 'remote-box',
      } as ProviderConfig,
    );
    registerRemoteProvider(host, remote);
    expect(host.customProviderIds.has('remote-box' as ProviderName)).toBe(true);

    clearRemoteProviders(host);
    expect(host.providers.has('remote-box' as ProviderName)).toBe(false);
    expect(host.customProviderIds.has('remote-box' as ProviderName)).toBe(false);
    // A user-defined custom provider survives the remote sweep.
    expect(host.providers.has('custom:mine' as ProviderName)).toBe(true);
  });
});

/* ── refresh ─────────────────────────────────────────────────────────── */

function refreshHost(overrides: Partial<ProviderRefreshHost> = {}): ProviderRefreshHost {
  return {
    providers: new Map(),
    providerConfigs: new Map(),
    customProviderIds: new Set(),
    verificationRecords: new Map(),
    circuitStates: new Map(),
    providerRefreshInFlight: new Map(),
    providerRefreshLastAt: new Map(),
    visibleProviderNames: () => [],
    isCircuitOpen: () => false,
    createProvider: (name, config) => new FakeProvider(name, config),
    verifyConnection: async () => ({ success: true }) as ProviderVerificationResult,
    getStatus: () => [] as ProviderStatusEntry[],
    ...overrides,
  };
}

describe('listModelCatalogRefreshTargets', () => {
  it('keeps enabled providers with a refresh hook; drops the rest', () => {
    const good = new FakeProvider('openai', { name: 'openai' } as ProviderConfig);
    const disabled = new FakeProvider('anthropic', { name: 'anthropic' } as ProviderConfig);
    const noHook = new FakeProvider('gemini', { name: 'gemini' } as ProviderConfig);
    noHook.refreshModels = undefined as unknown as FakeProvider['refreshModels'];
    const unavailable = new FakeProvider(
      'groq' as ProviderName,
      { name: 'groq' } as ProviderConfig,
    );
    unavailable.available = false;
    const host = refreshHost({
      providers: new Map([
        ['openai', good],
        ['anthropic', disabled],
        ['gemini', noHook],
        ['groq' as ProviderName, unavailable],
      ]),
      providerConfigs: new Map([
        ['openai', { name: 'openai' } as ProviderConfig],
        ['anthropic', { name: 'anthropic', disabled: true } as ProviderConfig],
        ['gemini', { name: 'gemini' } as ProviderConfig],
        ['groq' as ProviderName, { name: 'groq' } as ProviderConfig],
      ]),
    });
    expect(listModelCatalogRefreshTargets(host)).toEqual([good]);
  });

  it('skips custom providers whose credential probe failed', () => {
    const p = new FakeProvider('custom:x' as ProviderName, { name: 'custom:x' } as ProviderConfig);
    const host = refreshHost({
      providers: new Map([['custom:x' as ProviderName, p]]),
      providerConfigs: new Map([
        ['custom:x' as ProviderName, { name: 'custom:x', custom: true } as ProviderConfig],
      ]),
      customProviderIds: new Set(['custom:x' as ProviderName]),
      verificationRecords: new Map([
        ['custom:x' as ProviderName, { state: 'failed', checkedAt: 1, scope: 'key' }],
      ]),
    });
    expect(listModelCatalogRefreshTargets(host)).toEqual([]);
  });
});

describe('refreshModelCatalog', () => {
  it('is a no-op for an unknown provider and never throws on failure', async () => {
    const host = refreshHost();
    await refreshModelCatalog(host, 'openai'); // unknown: no-op

    const p = new FakeProvider('openai', { name: 'openai' } as ProviderConfig);
    p.refreshModels = () => Promise.reject(new Error('boom'));
    host.providers.set('openai', p);
    host.providerConfigs.set('openai', { name: 'openai' } as ProviderConfig);
    await refreshModelCatalog(host, 'openai'); // failure stays non-fatal
  });
});

describe('refreshProviderInstance', () => {
  it('fails when no config is stored', () => {
    const host = refreshHost();
    expect(refreshProviderInstance(host, 'openai').success).toBe(false);
  });

  it('rebuilds the provider and resets its circuit', () => {
    const host = refreshHost({
      providerConfigs: new Map([['openai', { name: 'openai' } as ProviderConfig]]),
      circuitStates: new Map([['openai', { failures: 5, openedAt: 1 } as CircuitState]]),
    });
    const result = refreshProviderInstance(host, 'openai');
    expect(result.success).toBe(true);
    expect(host.providers.get('openai')).toBeDefined();
    expect(host.circuitStates.has('openai')).toBe(false);
  });
});

describe('explicit scoped catalog-only refresh for Image Studio', () => {
  it("actual local factory refuses placeholder/auth/base mismatches and admits exact keyed /v1",()=>{
    const cfg:ProviderConfig={name:"local",disabled:false,baseUrl:"http://127.0.0.1:1234/v1",apiKey:"synthetic"};
    const instance=(config:ProviderConfig)=>createProviderInstance("local",config,new Set());
    expect(typeof instance(cfg)?.refreshImageCapabilityCatalog).toBe("function");
    expect(instance({...cfg,apiKey:undefined})?.refreshImageCapabilityCatalog).toBeUndefined();
    expect(instance({...cfg,baseUrl:"http://127.0.0.1:1234"})?.refreshImageCapabilityCatalog).toBeUndefined();
    expect(instance({...cfg,headers:{"x-synthetic":"fixture"}})?.refreshImageCapabilityCatalog).toBeUndefined();
  });

  const name = 'custom:studio-test' as ProviderName;
  function config(account='A', revision='r1'): ProviderConfig {
    return {name,custom:true,kind:'openai',baseUrl:'https://synthetic.invalid/v1',apiKey:'FAKE',disabled:false,activeAccountId:account,customImageConnectionRevision:revision};
  }
  it('requires exact account and revision before refreshing only the captured adapter', async () => {
    const cfg = config(), p = new FakeProvider(name,cfg);
    let refreshes=0, verifies=0;
    p.refreshModels = async () => {throw new Error('generic refresh must not run');};
    expect(typeof p.refreshImageCapabilityCatalog).toBe('undefined');
    const host=refreshHost({providers:new Map([[name,p]]),providerConfigs:new Map([[name,cfg]])});
    host.verifyConnection=async()=>{verifies++; return {success:true};};
    const opts={catalogOnly:true,expectedAccountId:'A',expectedImageRevision:'r1',now:1000};
    expect((await refreshProviderAndVerify(host,name,{...opts,expectedAccountId:'B'})).skipped).toBe('configuration_changed');
    expect((await refreshProviderAndVerify(host,name,{...opts,expectedImageRevision:'old'})).skipped).toBe('configuration_changed');
    expect((await refreshProviderAndVerify(host,name,{catalogOnly:true,expectedAccountId:'A',now:1000})).skipped).toBe('configuration_changed');
    expect(refreshes).toBe(0);
    host.providers.set(name,new FakeProvider(name,config('B','r2')));
    expect((await refreshProviderAndVerify(host,name,opts)).skipped).toBe('configuration_changed');
    host.providers.set(name,p);
    expect((await refreshProviderAndVerify(host,name,opts)).skipped).toBe('catalog_unavailable');
    expect(host.providerRefreshLastAt.has(name)).toBe(false);
    p.refreshImageCapabilityCatalog=async()=>{refreshes++;return true;};
    expect((await refreshProviderAndVerify(host,name,opts)).skipped).toBeUndefined();
    expect(refreshes).toBe(1);expect(verifies).toBe(0);
    expect((await refreshProviderAndVerify(host,name,{...opts,now:1500})).skipped).toBe('cooldown');
    expect(refreshes).toBe(1);
  });
  it('does not join an in-flight refresh, and discards A→B→A even if the account label returns',async()=>{
    const cfg=config(),p=new FakeProvider(name,cfg);const host=refreshHost({providers:new Map([[name,p]]),providerConfigs:new Map([[name,cfg]])});
    let finish!:()=>void;let refreshes=0;let verifies=0;
    p.refreshImageCapabilityCatalog=()=>{refreshes++;return new Promise<boolean>(resolve=>{finish=()=>resolve(true);});};
    host.verifyConnection=async()=>{verifies++;return {success:true};};
    const opts={catalogOnly:true,expectedAccountId:'A',expectedImageRevision:'r1',now:1000};
    const running=refreshProviderAndVerify(host,name,opts);
    expect((await refreshProviderAndVerify(host,name,opts)).skipped).toBe('in_flight');
    // A normal verify request must not be satisfied by a catalog-only run.
    expect((await refreshProviderAndVerify(host,name,{now:1000})).skipped).toBe('in_flight');
    const other=config('B','r2');host.providerConfigs.set(name,other);host.providers.set(name,new FakeProvider(name,other));
    const returned=config('A','r1');host.providerConfigs.set(name,returned);host.providers.set(name,new FakeProvider(name,returned));
    finish();expect((await running).skipped).toBe('configuration_changed');
    expect(refreshes).toBe(1);expect(verifies).toBe(0);expect(host.providerRefreshInFlight.size).toBe(0);
  });
});

describe('refreshProviderAndVerify', () => {
  it('runs the verify, refreshes the catalog, and records the timestamp', async () => {
    const host = refreshHost();
    let verifyCalls = 0;
    host.verifyConnection = async () => {
      verifyCalls += 1;
      return { success: true } as ProviderVerificationResult;
    };
    const first = (await refreshProviderAndVerify(host, 'openai', {
      now: 1_000,
    })) as ProviderRefreshResult;
    expect(verifyCalls).toBe(1);
    expect(first.name).toBe('openai');
    expect(host.providerRefreshLastAt.get('openai')).toBe(1_000);
  });

  it('skips a second manual refresh inside the cooldown window', async () => {
    const host = refreshHost();
    let verifyCalls = 0;
    host.verifyConnection = async () => {
      verifyCalls += 1;
      return { success: true } as ProviderVerificationResult;
    };
    await refreshProviderAndVerify(host, 'openai', { now: 1_000 });
    const second = await refreshProviderAndVerify(host, 'openai', { now: 5_000 });
    expect((second as { skipped?: string }).skipped).toBe('cooldown');
    expect(verifyCalls).toBe(1);
  });

  it('clears a stale circuit and any key-invalid marker before probing', async () => {
    const cleared: ProviderName[] = [];
    const host = refreshHost({
      circuitStates: new Map([['openai', { failures: 9, openedAt: 1 } as CircuitState]]),
      clearKeyInvalid: (name) => cleared.push(name),
    });
    await refreshProviderAndVerify(host, 'openai', { now: 1_000 });
    expect(host.circuitStates.has('openai')).toBe(false);
    expect(cleared).toEqual(['openai']);
  });

  it('coalesces concurrent refreshes into one in-flight run', async () => {
    const host = refreshHost();
    let resolveVerify!: (v: ProviderVerificationResult) => void;
    host.verifyConnection = () =>
      new Promise<ProviderVerificationResult>((r) => {
        resolveVerify = r;
      });
    const a = refreshProviderAndVerify(host, 'openai', { now: 1_000 });
    const b = refreshProviderAndVerify(host, 'openai', { now: 1_000 });
    resolveVerify({ success: true } as ProviderVerificationResult);
    const [ra, rb] = await Promise.all([a, b]);
    expect(ra).toBe(rb);
    expect(host.providerRefreshInFlight.size).toBe(0);
  });
});
