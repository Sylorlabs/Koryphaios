import { afterEach, expect, test } from 'bun:test';
import type { ProviderConfig } from '@koryphaios/shared';
import { ClineProvider, CLINE_API_BASE_URL } from '../cline';
import { __resetModelsDevCacheForTesting } from '../models-dev';
import { providerCapabilityView } from '../provider-capability-view';
import { setContext } from '../../context';

const orig = globalThis.fetch;
const richUrl = 'https://api.cline.bot/api/v1/ai/cline/models';
const badgesUrl = 'https://api.cline.bot/api/v1/ai/cline/recommended-models';
const modelsUrl = CLINE_API_BASE_URL + '/models';

afterEach(() => {
  globalThis.fetch = orig;
  __resetModelsDevCacheForTesting();
});

function row(id: string, out: unknown, input: unknown = ['text']) {
  return { id, name: id, architecture: { input_modalities: input, output_modalities: out }, supported_parameters: ['temperature'] };
}

test('Cline raw public output joined only to served IDs; unknown, input-only, mixed, contradictory and explicit-empty are distinct', async () => {
  __resetModelsDevCacheForTesting();
  let failed = false;
  let lists = 0;
  let publicCatalogs = 0;
  globalThis.fetch = (async (input, init) => {
    const req = input instanceof Request ? input : undefined;
    const url = req?.url ?? String(input);
    const headers = new Headers(req?.headers ?? init?.headers);
    if (url === 'https://models.dev/api.json') return Response.json({});
    if (url === richUrl) {
      expect(headers.get('authorization')).toBeNull();
      publicCatalogs++;
      return Response.json(failed ? { bad: true } : { data: [
        row('neutral-media', ['image']),
        row('neutral-vision', ['text'], ['image','text']),
        row('flux-looking-text', ['text']),
        row('mixed', ['text','image']),
        row('empty', []),
        row('duplicate', ['text']), row('duplicate', ['image']),
        row('unserved-public', ['video']),
        row('malformed', { type:'image' }),
      ]});
    }
    if (url === badgesUrl) {
      expect(headers.get('authorization')).toBeNull();
      return Response.json({ recommended:[],free:[] });
    }
    if (url === modelsUrl) {
      expect(headers.get('authorization')).toBe('Bearer synthetic-cline');
      lists++;
      return Response.json({object:'list',data:['neutral-media','neutral-vision','flux-looking-text','mixed','empty','duplicate','bare','malformed'].map(id=>({id,object:'model'}))});
    }
    throw new Error('Unexpected synthetic request');
  }) as unknown as typeof fetch;
  const config: ProviderConfig={ name:'cline',baseUrl:CLINE_API_BASE_URL,apiKey:'synthetic-cline',activeAccountId:'one',disabled:false };
  const provider=new ClineProvider(config);
  await provider.refreshModels(true);
  const view=provider.getModelCapabilityCatalog(config);
  expect(view.state).toBe('fresh');
  expect(view.models).toHaveLength(8);
  const lookup=(id: string)=>view.models.find(model=>model.id===id);
  expect(lookup('unserved-public')).toBeUndefined();
  expect(lookup('neutral-media')).toMatchObject({source:'provider-catalog',availability:'reported',output:{state:'stated',values:['image']},endpoints:{state:'unknown'}});
  expect(lookup('neutral-vision')).toMatchObject({input:{state:'stated',values:['image','text']},output:{state:'stated',values:['text']}});
  expect(lookup('bare')).toMatchObject({output:{state:'unknown'},input:{state:'unknown'}});
  expect(lookup('empty')?.output).toEqual({state:'stated',values:[]});
  expect(lookup('duplicate')?.output.state).toBe('conflict');
  expect(lookup('malformed')?.output.state).toBe('conflict');
  expect(provider.listModels().map(model=>model.id).sort()).toEqual(['bare','flux-looking-text','mixed','neutral-vision']);
  expect(provider.getModelCapabilityCatalog({...config,activeAccountId:'different'})).toEqual({state:'stale',models:[]});
  expect(provider.getModelCapabilityCatalog({...config,baseUrl:'https://other.invalid'}).state).toBe('stale');
  setContext({ providers: {
    getConfigs: () => ({ cline: config }),
    get: () => provider,
  } } as never);
  const publicView=await providerCapabilityView('cline','one');
  expect(publicView).toMatchObject({provider:'cline',accountId:'one',evidence:'public-metadata',entitlement:'unverified',catalog:{state:'fresh'}});
  expect(JSON.stringify(publicView)).not.toContain('synthetic-cline');
  await expect(providerCapabilityView('cline','different')).rejects.toThrow('account changed');
  expect(lists).toBe(1);
  failed=true;
  await provider.refreshModels(true);
  expect(provider.getModelCapabilityCatalog(config)).toEqual({state:'unavailable',models:[]});
  expect(lists).toBe(1);
  expect(publicCatalogs).toBe(2);
});

test('Cline stale cached SDK identity cannot serve a different account or make a new request', async () => {
  __resetModelsDevCacheForTesting();
  let gets = 0;
  globalThis.fetch = (async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === 'https://models.dev/api.json') return Response.json({});
    gets++;
    if (url === richUrl) return Response.json({data:[row('x',['text'])]});
    if (url === badgesUrl) return Response.json({recommended:[],free:[]});
    if (url === modelsUrl) return Response.json({object:'list',data:[{id:'x'}]});
    throw new Error('Unexpected synthetic request');
  }) as unknown as typeof fetch;
  const config: ProviderConfig={name:'cline',apiKey:'synthetic-one',activeAccountId:'one',disabled:false};
  const provider=new ClineProvider(config);
  await provider.refreshModels(true);
  expect(provider.getModelCapabilityCatalog(config).state).toBe('fresh');
  expect(gets).toBe(3);
  config.apiKey='synthetic-two';
  config.activeAccountId='two';
  await provider.refreshModels(true);
  expect(provider.getModelCapabilityCatalog(config)).toEqual({state:'stale',models:[]});
  expect(provider.listModels()).toEqual([]);
  expect(gets).toBe(3);
});

test('Cline keeps its actual 30-minute freshness window, then refreshes on demand without stale evidence', async () => {
  __resetModelsDevCacheForTesting();
  const realNow=Date.now;
  let now=1_700_000_000_000;
  let servedGets=0;
  Date.now=()=>now;
  try {
    globalThis.fetch=(async (input) => {
      const url=input instanceof Request ? input.url : String(input);
      if (url==='https://models.dev/api.json') return Response.json({});
      if (url===richUrl) return Response.json({data:[row('fresh-text',['text'])]});
      if (url===badgesUrl) return Response.json({recommended:[],free:[]});
      if (url===modelsUrl) { servedGets++; return Response.json({object:'list',data:[{id:'fresh-text'}]}); }
      throw new Error('Unexpected synthetic request');
    }) as unknown as typeof fetch;
    const config: ProviderConfig={name:'cline',apiKey:'synthetic',activeAccountId:'one',disabled:false};
    const provider=new ClineProvider(config);
    await provider.refreshModels(true);
    expect(provider.getModelCapabilityCatalog(config).state).toBe('fresh');
    now+=10*60_000;
    expect(provider.getModelCapabilityCatalog(config).state).toBe('fresh');
    expect(servedGets).toBe(1);
    now+=21*60_000;
    expect(provider.getModelCapabilityCatalog(config)).toEqual({state:'pending',models:[]});
    await provider.refreshModels(true);
    expect(provider.getModelCapabilityCatalog(config).state).toBe('fresh');
    expect(servedGets).toBe(2);
  } finally {
    Date.now=realNow;
  }
});

test('Cline account switch while public metadata pending never queries stale SDK; new adapter sees only its own exact served IDs', async () => {
  __resetModelsDevCacheForTesting();
  let entered!:()=>void; let release!:()=>void;
  const started=new Promise<void>(resolve=>{entered=resolve;});
  const pending=new Promise<void>(resolve=>{release=resolve;});
  let richGets=0;let servedGets=0;
  globalThis.fetch=(async(input,init)=>{
    const req=input instanceof Request?input:undefined;
    const url=req?.url??String(input);
    const headers=new Headers(req?.headers??init?.headers);
    if(url==='https://models.dev/api.json')return Response.json({});
    if(url===richUrl){
      richGets++;
      if(richGets===1){entered();await pending;}
      return Response.json({data:[row('old-only',['image']),row('new-only',['text'])]});
    }
    if(url===badgesUrl)return Response.json({recommended:[],free:[]});
    if(url===modelsUrl){
      servedGets++;
      expect(headers.get('authorization')).toBe('Bearer synthetic-new');
      return Response.json({object:'list',data:[{id:'new-only'}]});
    }
    throw new Error('Unexpected synthetic request');
  }) as unknown as typeof fetch;
  const oldConfig:ProviderConfig={name:'cline',apiKey:'synthetic-old',activeAccountId:'old',disabled:false};
  const old=new ClineProvider(oldConfig);
  const work=old.refreshModels(true);
  await started;
  oldConfig.apiKey='synthetic-new';oldConfig.activeAccountId='new';
  release();
  await work;
  expect(servedGets).toBe(0);
  expect(old.getModelCapabilityCatalog(oldConfig)).toEqual({state:'stale',models:[]});
  const replacement=new ClineProvider({...oldConfig});
  await replacement.refreshModels(true);
  expect(servedGets).toBe(1);
  expect(replacement.getModelCapabilityCatalog(oldConfig).models.map(model=>model.id)).toEqual(['new-only']);
  expect(replacement.getModelCapabilityCatalog({...oldConfig,activeAccountId:'old'}).state).toBe('stale');
});
