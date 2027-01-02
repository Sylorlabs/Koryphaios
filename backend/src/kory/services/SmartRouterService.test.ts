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

describe('SmartRouter complete catalog pricing',()=>{
  function candidate(id:string,input?:number,output?:number,tier='fast') {
    const s=status(id,id,tier);
    return {...s,allAvailableModels:[{...s.allAvailableModels[0],costPerMInputTokens:input,costPerMOutputTokens:output}]};
  }
  function choose(items:ReturnType<typeof candidate>[], trusted=(name:string)=>true) {
    const registry={getStatus:()=>items,isTrustedForRouting:trusted} as unknown as ProviderRegistry;
    return new SmartRouterService(registry).route({prompt:'implement feature',preferCheap:true});
  }
  it('partial/no/invalid rates do not win an equal tier on cost',()=>{
    for(const row of [candidate('partial',0),candidate('unknown'),candidate('negative',-1,0),candidate('nan',NaN,0)]) {
      expect(choose([row,candidate('known',3,4)])?.model).toBe('known');
    }
  });
  it('zero both is catalog zero, not input-only zero or subscription entitlement',()=>{
    const zero=choose([candidate('paid-output',0,5),candidate('zero',0,0)]);
    expect(zero?.model).toBe('zero');
    expect(zero?.reasoning).toContain('zero catalog token rate');
    expect(choose([candidate('paid-output',0,5)])?.reasoning).not.toContain('zero catalog token rate');
    expect(choose([candidate('partial',0)])?.reasoning).not.toContain('zero catalog token rate');
  });
  it('unknown-only still routes; trust/tier stay primary',()=>{
    expect(choose([candidate('unknown')])?.model).toBe('unknown');
    expect(choose([candidate('untrusted',0,0),candidate('trusted')],name=>name==='trusted')?.model).toBe('trusted');
    expect(choose([candidate('fast',0,0,'fast'),candidate('cheap',undefined,undefined,'cheap')])?.model).toBe('cheap');
  });
});
