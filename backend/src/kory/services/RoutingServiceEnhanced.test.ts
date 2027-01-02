import { describe, expect, it } from 'bun:test';
import { RoutingServiceEnhanced, splitProviderModel } from './RoutingServiceEnhanced';

describe('provider model routing', () => {
  it('preserves account-scoped model IDs containing colons', () => {
    const value = 'codex:codex-account:YWNjb3VudA:gpt-5.6-sol';
    expect(splitProviderModel(value)).toEqual({
      provider: 'codex',
      model: 'codex-account:YWNjb3VudA:gpt-5.6-sol',
    });

    const routing = new RoutingServiceEnhanced({
      config: {
        providers: {},
        agents: {
          manager: { model: 'test' },
          coder: { model: 'test' },
          task: { model: 'test' },
        },
        dataDirectory: '.',
      },
    }).resolveActiveRouting(value);
    expect(routing).toEqual({
      provider: 'codex',
      model: 'codex-account:YWNjb3VudA:gpt-5.6-sol',
    });
  });

  it('splits custom provider selections on the second colon', () => {
    const value = 'custom:my-llm:my-model-a';
    expect(splitProviderModel(value)).toEqual({
      provider: 'custom:my-llm',
      model: 'my-model-a',
    });

    const routing = new RoutingServiceEnhanced({
      config: {
        providers: {},
        agents: {
          manager: { model: 'test' },
          coder: { model: 'test' },
          task: { model: 'test' },
        },
        dataDirectory: '.',
      },
    }).resolveActiveRouting(value);
    expect(routing).toEqual({
      provider: 'custom:my-llm',
      model: 'my-model-a',
    });
  });
});

describe('configured route identities', () => {
  for (const [provider, model] of [
    ['acp:local-agent', 'large:v2'],
    ['custom:local-models', 'model:latest'],
    ['codex', 'codex-account:YWNjb3VudA:gpt-5.6-sol'],
  ]) {
    it(`keeps the full ${provider} assignment and picker id`, () => {
      const pin = `${provider}:${model}`;
      const routing = new RoutingServiceEnhanced({
        config: { assignments: { general: pin } } as never,
      });
      expect(routing.resolveActiveRouting('auto')).toEqual({ provider, model });
      expect(routing.resolveActiveRouting(pin)).toEqual({ provider, model });
    });
  }
});
