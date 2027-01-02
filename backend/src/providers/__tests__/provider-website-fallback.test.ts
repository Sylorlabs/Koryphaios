import { describe, expect, it } from 'bun:test';
import type { ModelDef, ProviderName } from '@koryphaios/shared';
import {
  getProviderManifestEntry,
  ProviderName as ProviderIds,
  PROVIDER_SHARE_RISK,
} from '@koryphaios/shared';
import { getProviderDisplay } from '../provider-display';
import { generateProviderLabel } from '../provider-taxonomy';
import { PROVIDER_BASE_URLS } from '../api-endpoints';
import { CapabilityRegistry } from '../CapabilityRegistry';
import type { ProviderRegistry } from '../registry';
import type { Provider } from '../types';

describe('provider website key links', () => {
  it('shows the SpaceXSI brand without changing the existing xai integration', () => {
    expect(generateProviderLabel('xai')).toBe('SpaceXSI');
    expect(getProviderDisplay('xai')).toMatchObject({
      label: 'SpaceXSI',
      credentialUrl: 'https://console.x.ai/',
    });
    expect(ProviderIds.XAI).toBe('xai');
    expect(getProviderManifestEntry('xai')).toMatchObject({
      name: 'xai',
      authMode: 'api_key',
      envKeys: ['XAI_API_KEY'],
      baseUrl: 'https://api.x.ai',
    });
    expect(PROVIDER_BASE_URLS.xai).toBe('https://api.x.ai/v1');
    expect(PROVIDER_SHARE_RISK.xai).toMatchObject({ risk: 'ok' });
    expect(PROVIDER_SHARE_RISK.xai.reason).toContain('SpaceXSI');
    expect(getProviderDisplay('grok')?.label).toBe('Grok Build');
    expect(getProviderManifestEntry('spacexsi')).toBeUndefined();
  });

  it('points each website-auth provider at its official key page', () => {
    expect(getProviderDisplay('qwen')?.credentialUrl).toBe('https://bailian.console.aliyun.com/');
    expect(getProviderDisplay('zai')?.credentialUrl).toBe('https://z.ai/manage-apikey/apikey-list');
    expect(getProviderDisplay('google')?.credentialUrl).toBe('https://aistudio.google.com/apikey');
    expect(getProviderDisplay('aistudio')?.credentialUrl).toBe(
      'https://aistudio.google.com/apikey',
    );
    expect(getProviderDisplay('perplexity')?.credentialUrl).toBe('https://www.perplexity.ai/api');
    expect(getProviderDisplay('stepfun')?.credentialUrl).toBe('https://platform.stepfun.com/');
    expect(getProviderDisplay('claude')?.credentialUrl).toBe('https://claude.ai/');
    expect(getProviderDisplay('codex')?.credentialUrl).toBe('https://chatgpt.com/');
    expect(getProviderDisplay('codex-auth')?.credentialUrl).toBe('https://chatgpt.com/settings/usage');
  });
});

function model(
  id: string,
  provider: string,
  tier: ModelDef['tier'],
  contextWindow: number,
): ModelDef {
  return {
    id,
    name: id,
    provider: provider as ProviderName,
    contextWindow,
    maxOutputTokens: 8_192,
    supportsStreaming: true,
    tier,
  };
}

function stubProvider(name: string, models: ModelDef[]): Provider {
  return { name: name as ProviderName, listModels: () => models } as unknown as Provider;
}

function stubRegistry(
  providers: Provider[],
  trusted: (name: ProviderName) => boolean,
): ProviderRegistry {
  return {
    getAvailable: () => providers,
    isTrustedForRouting: (name: ProviderName) => trusted(name),
  } as unknown as ProviderRegistry;
}

describe('auto-detection as routing fallback', () => {
  it('prefers a verified provider over higher-scoring detected-only material', () => {
    const detected = stubProvider('detected-p', [
      model('flashy', 'detected-p', 'flagship', 1_000_000),
    ]);
    const verified = stubProvider('verified-p', [model('steady', 'verified-p', 'fast', 128_000)]);
    const registry = new CapabilityRegistry(
      stubRegistry([detected, verified], (name) => name === 'verified-p'),
    );
    // Without the trust band the flagship 1M-context model would win on score.
    expect(registry.findBestModel()).toEqual({ model: 'steady', provider: 'verified-p' });
  });

  it('still picks by score when trust is equal', () => {
    const a = stubProvider('a', [model('big', 'a', 'flagship', 1_000_000)]);
    const b = stubProvider('b', [model('small', 'b', 'fast', 128_000)]);
    const bothTrusted = new CapabilityRegistry(stubRegistry([a, b], () => true));
    expect(bothTrusted.findBestModel()).toEqual({ model: 'big', provider: 'a' });
    const noneTrusted = new CapabilityRegistry(stubRegistry([a, b], () => false));
    expect(noneTrusted.findBestModel()).toEqual({ model: 'big', provider: 'a' });
  });
});

describe('CapabilityRegistry complete cost evidence',()=>{
  function choose(rows:ModelDef[], preferCheap=true, trusted=(name:ProviderName)=>true, vision=false){
    const providers=rows.map(row=>stubProvider(row.provider,[row]));
    return new CapabilityRegistry(stubRegistry(providers,trusted)).findBestModel({preferCheap,vision});
  }
  function costModel(id:string,input?:number,output?:number,vision=false):ModelDef {
    return {...model(id,id,'fast',128_000),costPerMInputTokens:input,costPerMOutputTokens:output,vision};
  }
  it('partial absent invalid cost cannot win a cheap comparison',()=>{
    for(const partial of [costModel('partial',0),costModel('unknown'),costModel('nan',NaN,0),costModel('negative',-1,0)]) {
      expect(choose([partial,costModel('paid',3,4)])?.model).toBe('paid');
    }
    expect(choose([costModel('paid',3,4),costModel('zero',0,0)])?.model).toBe('zero');
    expect(choose([costModel('unknown'),costModel('expensive',1000,1000)])?.model).toBe('expensive');
  });
  it('preferCheap is a tie-break, not a downgrade from preferred capability tier',()=>{
    const preferred = {...costModel('preferred-unknown'),tier:'flagship' as const};
    const lower = {...costModel('known-lower',1000,1000),tier:'fast' as const};
    const registry = new CapabilityRegistry(stubRegistry([stubProvider(preferred.provider,[preferred]),stubProvider(lower.provider,[lower])],()=>true));
    expect(registry.findBestModel({preferCheap:true,preferredTier:'flagship'})?.model).toBe('preferred-unknown');
    expect(registry.findBestModel({preferCheap:false,preferredTier:'flagship'})?.model).toBe('preferred-unknown');
  });
  it('preserves unknown-only, trust and hard vision requirements',()=>{
    expect(choose([costModel('unknown')])?.model).toBe('unknown');
    expect(choose([costModel('untrusted',0,0),costModel('trusted')],true,name=>name==='trusted')?.model).toBe('trusted');
    expect(choose([costModel('no-vision',0,0),costModel('has-vision',undefined,undefined,true)],true,()=>true,true)?.model).toBe('has-vision');
  });
});
