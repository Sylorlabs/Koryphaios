import { describe, expect, it } from 'bun:test';
import { RoutingServiceEnhanced, UnknownPreferredModelError } from './RoutingServiceEnhanced';

/**
 * Routing only reads these fields off a provider status, so the stub stays
 * minimal: name, the availability triad, and the two model lists.
 */
interface StubStatus {
  name: string;
  adapterAvailable: boolean;
  enabled: boolean;
  circuitOpen: boolean;
  models: string[];
  allAvailableModels: Array<{ id: string; aliases?: string[] }>;
}

function registryWith(statuses: StubStatus[]) {
  return {
    getStatus: () => statuses,
    // Cheap provider-name lookup; pinned resolution uses it instead of the
    // expensive `getStatus()` for `provider:model` pins.
    get: (name: string) => (statuses.some((s) => s.name === name) ? { name } : undefined),
  } as never;
}

function status(
  name: string,
  models: string[],
  aliases: Record<string, string[]> = {},
): StubStatus {
  return {
    name,
    adapterAvailable: true,
    enabled: true,
    circuitOpen: false,
    models,
    allAvailableModels: models.map((id) => ({ id, ...(aliases[id] ? { aliases: aliases[id] } : {}) })),
  };
}

const baseConfig = {
  providers: {},
  agents: {
    manager: { model: 'test' },
    coder: { model: 'test' },
    task: { model: 'test' },
  },
  dataDirectory: '.',
} as never;

const registry = registryWith([
  status('codex', ['codex-account:YWNjb3VudA:gpt-6-luna', 'gpt-6-astra'], {
    'gpt-6-astra': ['astra'],
  }),
  status('codebuddy', ['codebuddy-default', 'codebuddy-deepseek-v4-pro']),
  status('antigravity', ['antigravity-claude-sonnet-5-5']),
  status('devin', ['adaptive', 'swe-2-1']),
  status('workbuddy-desktop', ['workbuddy-desktop-auto']),
]);

function resolve(preferredModel: string) {
  return new RoutingServiceEnhanced({ config: baseConfig, providers: registry }).resolveActiveRouting(
    preferredModel,
  );
}

describe('pinned model resolution', () => {
  it('honors a provider:model pin literally', () => {
    expect(resolve('devin:adaptive')).toEqual({ provider: 'devin', model: 'adaptive' });
    expect(resolve('antigravity:antigravity-claude-sonnet-5-5')).toEqual({
      provider: 'antigravity',
      model: 'antigravity-claude-sonnet-5-5',
    });
  });

  it('resolves a picker id whose first segment is not a provider name', () => {
    // The live regression: `codex-account:<b64>:gpt-6-luna` looked like provider
    // "codex-account", failed to parse, and was silently answered by
    // workbuddy-desktop instead of codex.
    expect(resolve('codex-account:YWNjb3VudA:gpt-6-luna')).toEqual({
      provider: 'codex',
      model: 'codex-account:YWNjb3VudA:gpt-6-luna',
    });
  });

  it('resolves bare picker ids through the live catalog, never another provider', () => {
    expect(resolve('codebuddy-default')).toEqual({
      provider: 'codebuddy',
      model: 'codebuddy-default',
    });
    expect(resolve('antigravity-claude-sonnet-5-5')).toEqual({
      provider: 'antigravity',
      model: 'antigravity-claude-sonnet-5-5',
    });
    expect(resolve('gpt-6-astra')).toEqual({ provider: 'codex', model: 'gpt-6-astra' });
  });

  it('resolves an alias to the canonical model id', () => {
    expect(resolve('astra')).toEqual({ provider: 'codex', model: 'gpt-6-astra' });
  });

  it('fails loudly instead of substituting another provider', () => {
    expect(() => resolve('not-a-real-model')).toThrow(UnknownPreferredModelError);
    try {
      resolve('not-a-real-model');
      throw new Error('expected a throw');
    } catch (error) {
      const err = error as UnknownPreferredModelError;
      expect(err.code).toBe('UNKNOWN_PREFERRED_MODEL');
      expect(err.requested).toBe('not-a-real-model');
      expect(err.message).toContain('"not-a-real-model"');
      // The message names what IS available so the user can recover.
      expect(err.message).toContain('codebuddy-default');
      expect(err.available).toContain('devin:adaptive');
    }
  });

  it('requires a provider when a bare model id would depend on catalog order', () => {
    const routing = new RoutingServiceEnhanced({
      config: baseConfig,
      providers: registryWith([status('openai', ['shared']), status('codex', ['shared'])]),
    });
    expect(() => routing.resolveActiveRouting('shared')).toThrow('ambiguous');
    expect(routing.resolveActiveRouting('codex:shared')).toEqual({ provider: 'codex', model: 'shared' });
  });

  it('still auto-routes when nothing is pinned', () => {
    const routing = new RoutingServiceEnhanced({ config: baseConfig, providers: registry });
    const auto = routing.resolveActiveRouting('auto');
    expect(typeof auto.provider).toBe('string');
    expect(typeof auto.model).toBe('string');
  });
});
