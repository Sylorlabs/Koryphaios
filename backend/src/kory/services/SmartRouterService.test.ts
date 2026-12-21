import { describe, expect, it } from 'bun:test';
import { SmartRouterService } from './SmartRouterService';
import type { ProviderRegistry } from '../../providers/registry';

function status(name: string, model: string, tier?: string) {
  return {
    name,
    adapterAvailable: true,
    enabled: true,
    circuitOpen: false,
    models: [model],
    allAvailableModels: [
      { id: model, tier, canReason: false, costPerMInputTokens: 0, deprecated: false },
    ],
  };
}

describe('SmartRouterService trust ranking', () => {
  it('prefers a verified provider over a merely detected free flagship', () => {
    const providers = {
      getStatus: () => [
        status('codebuddy', 'codebuddy-default', 'flagship'),
        status('devin', 'swe-2-1', undefined),
      ],
      isTrustedForRouting: (name: string) => name === 'devin',
    } as unknown as ProviderRegistry;

    const decision = new SmartRouterService(providers).route({
      prompt: 'implement the feature',
      domain: 'general',
    });

    expect(decision?.provider).toBe('devin');
    expect(decision?.model).toBe('swe-2-1');
  });

  it('still routes to a detected provider when nothing trusted qualifies', () => {
    const providers = {
      getStatus: () => [status('codebuddy', 'codebuddy-default', 'flagship')],
      isTrustedForRouting: () => false,
    } as unknown as ProviderRegistry;

    const decision = new SmartRouterService(providers).route({
      prompt: 'implement the feature',
      domain: 'general',
    });

    expect(decision?.provider).toBe('codebuddy');
  });
});
