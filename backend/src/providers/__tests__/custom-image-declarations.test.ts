import { describe, expect, test } from 'bun:test';
import type { ProviderConfig, ModelCapabilityCatalog } from '@koryphaios/shared';
import { readModelCapability } from '../model-capability-catalog';
import { currentCustomImageDeclaration, eligibleDeclaredCustomImages, replaceCustomImageDeclaration, invalidateCustomImageDeclarations } from '../custom-image-declarations';
const cfg=():ProviderConfig=>({name:'custom:synthetic',custom:true,kind:'openai',baseUrl:'https://synthetic.invalid/v1',apiKey:'FAKE_KEY',activeAccountId:'A',disabled:false});
const record=(raw: unknown,id='H4 image')=>readModelCapability(raw,id);
const fresh=(...models:ReturnType<typeof record>[]):ModelCapabilityCatalog=>({state:'fresh',models});
describe('explicit custom image declaration scope and provider evidence',()=>{
  test('unknown H4 explicit allowed; exact scope invalidates, no name inference',()=>{
    const c=cfg();
    expect(eligibleDeclaredCustomImages(c,fresh(record({})))).toEqual([]);
    expect(replaceCustomImageDeclaration(c,{expectedRevision:null,accountId:'A',models:['H4 image']},fresh(record({})))).toEqual({ok:true});
    expect(eligibleDeclaredCustomImages(c,fresh(record({})))).toEqual(['H4 image']);
    expect(eligibleDeclaredCustomImages({...c,activeAccountId:'B'},fresh(record({})))).toEqual([]);
    expect(eligibleDeclaredCustomImages({...c,baseUrl:'https://other.invalid/v1'},fresh(record({})))).toEqual([]);
    expect(eligibleDeclaredCustomImages(c,{state:'stale',models:[]})).toEqual([]);
    const oldRevision=c.customImageConnectionRevision;
    invalidateCustomImageDeclarations(c);
    expect(currentCustomImageDeclaration(c)).toEqual([]);
    expect(c.customImageConnectionRevision).not.toBe(oldRevision);
    expect(replaceCustomImageDeclaration(c,{expectedRevision:oldRevision!,accountId:'A',models:['H4 image']})).toEqual({ok:false,reason:'changed'});
  });
  test('provider contradictory/nonimage/wrong route/excluded metadata wins over declaration',()=>{
    const c=cfg();
    expect(replaceCustomImageDeclaration(c,{expectedRevision:null,accountId:'A',models:['H4 image']})).toEqual({ok:true});
    for(const row of [
      record({output_modalities:['text'],input_modalities:['image']}),
      record({output_modalities:['image'],architecture:{output_modalities:['text']}}),
      record({output_modalities:['image'],endpoints:['/v1/chat/completions']}),
      {...record({output_modalities:['image']}),availability:'excluded' as const},
    ]) expect(eligibleDeclaredCustomImages(c,fresh(row))).toEqual([]);
  });
  test('unsupported adapter, header, dual credentials, disabled or custom origin without explicit declaration reject',()=>{
    for(const c of [
      {...cfg(),kind:'anthropic' as const},{...cfg(),adapter:'other'},
      {...cfg(),headers:{Authorization:'FAKE_HEADER'}},{...cfg(),authToken:'FAKE_OTHER'},
      {...cfg(),disabled:true},{...cfg(),baseUrl:'file:///synthetic'},
    ]) expect(replaceCustomImageDeclaration(c,{expectedRevision:null,accountId:'A',models:['x']})).toEqual({ok:false,reason:'unsupported'});
    expect(replaceCustomImageDeclaration(cfg(),{expectedRevision:null,accountId:'A',models:['x','x']})).toEqual({ok:false,reason:'invalid'});
  });
});

describe('actual provider credential lifecycle invalidates custom declaration',()=>{
  test('preference-only edit keeps scope, credential rotation and disconnect invalidate',async()=>{
    const { setProviderCredentials,removeProviderApiKey }=await import('../provider-credentials');
    const c=cfg();
    expect(replaceCustomImageDeclaration(c,{expectedRevision:null,accountId:'A',models:['H4 image']})).toEqual({ok:true});
    const before=c.customImageConnectionRevision;
    const configs=new Map([[c.name,c]]);
    const fake=(config:ProviderConfig)=>({name:config.name,config,isAvailable:()=>true,listModels:()=>[],refreshModels:()=>undefined});
    const providers=new Map([[c.name,fake(c)]]);
    const host={
      visibleProviderNames:()=>[c.name],providerConfigs:configs,providers,
      circuitStates:new Map(),verificationRecords:new Map([[c.name,{state:'detected',scope:'catalog',checkedAt:1}]]),
      userDisconnected:new Set(),autoDetectedSources:new Map(),
      authModeFor:()=> 'api_key',isCustomProvider:()=>true,hasBedrockEnvironment:()=>false,
      createProvider:(_name:string,config:ProviderConfig)=>fake(config),
      verifyConnection:async()=>({success:true,state:'detected',scope:'catalog'}),
      clearKeyInvalid:()=>{},
    } as never;
    expect((await setProviderCredentials(host,c.name,{selectedModels:['any']},{preferenceOnly:true})).success).toBe(true);
    const pref=configs.get(c.name)!;
    expect(pref.customImageConnectionRevision).toBe(before);
    expect(currentCustomImageDeclaration(pref)).toEqual(['H4 image']);
    expect((await setProviderCredentials(host,c.name,{apiKey:'NEW_FAKE_KEY'})).success).toBe(true);
    const rotated=configs.get(c.name)!;
    expect(rotated.customImageConnectionRevision).not.toBe(before);
    expect(currentCustomImageDeclaration(rotated)).toEqual([]);
    expect(replaceCustomImageDeclaration(rotated,{expectedRevision:rotated.customImageConnectionRevision!,accountId:'A',models:['H4 image']})).toEqual({ok:true});
    const again=rotated.customImageConnectionRevision;removeProviderApiKey(host,c.name);
    expect(rotated.customImageConnectionRevision).not.toBe(again);
    expect(currentCustomImageDeclaration(rotated)).toEqual([]);
  });
});
