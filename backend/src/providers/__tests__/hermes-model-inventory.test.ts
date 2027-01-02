import { describe, expect, test } from 'bun:test';
import { readHermesAcpInventory, type HermesInventoryScope } from '../acp/hermes-model-inventory';
import { selectHermesAccount } from '../hermes-account-selection';
import { AcpClient } from '../acp/client';
const owner: HermesInventoryScope = {provider:'hermes',accountId:'fake-A',profileIdentity:'fake-profile-A',generation:'g1'};
const first='openrouter:example/model';
const second='custom:synthetic:example/model:fast';
const legacy = {models:{currentModelId:first,availableModels:[{modelId:first,name:'model'},{modelId:second,name:'same bare model on another provider'}]}};
const parse=(response:unknown, current:HermesInventoryScope|undefined=owner)=>readHermesAcpInventory(response,owner,current);
describe('Hermes read-only profile-bound ACP model inventory',()=>{
  test('actual installed legacy shape preserves exact provider-qualified IDs and current, never verifies selection',()=>{
    const result=parse(legacy);
    expect(result).toEqual({scope:owner,source:'legacy-models',reportedModelIds:[first,second],currentModelId:first,currentModelListed:true,selectionVerified:false});
    expect(result?.scope).not.toBe(owner);
    expect(Object.isFrozen(result?.reportedModelIds)).toBe(true);
    const extra = {...owner, unexpected:'synthetic-never-return'};
    expect(readHermesAcpInventory(legacy,extra,owner)?.scope).toEqual(owner);
    const pathScope = {...owner,profileIdentity:'/synthetic/private-profile'};
    expect(readHermesAcpInventory(legacy,pathScope,pathScope)).toBeUndefined();
  });
  test('modern configOptions wins without rewriting or borrowing legacy IDs',()=>{
    const modern={...legacy,configOptions:[{id:'models',category:'model',type:'select',currentValue:second,options:[{value:second}]}]};
    expect(parse(modern)).toMatchObject({source:'config-options',reportedModelIds:[second],currentModelId:second});
    expect(parse({...legacy,configOptions:[{id:'mode',type:'select',options:[{value:'plan'}]}]})).toMatchObject({source:'legacy-models'});
  });
  test('duplicate or malformed modern selectors never fall back to legacy',()=>{
    const model={id:'model',type:'select',currentValue:first,options:[{value:first}]};
    expect(parse({...legacy,configOptions:[model,model]})).toBeUndefined();
    for(const options of [[{value:first},{value:first}],[{group:'a',options:[{value:first}]}],[{value:'auto'}],[{value:12}]])
      expect(parse({...legacy,configOptions:[{...model,options}]})).toBeUndefined();
    expect(parse({...legacy,configOptions:{}})).toBeUndefined();
  });
  test('invalid nested, duplicate and bare/unsafe legacy identities refuse, never manufacture auto',()=>{
    for(const availableModels of [[{modelId:first},{modelId:first}],[{modelId:'auto'}],[{modelId:'default'}],[{modelId:'hermes-agent'}],[{modelId:'https://example.invalid/x'}],[{modelId:'openrouter: x'}],[{models:[{modelId:first}]}]])
      expect(parse({models:{currentModelId:first,availableModels}})).toBeUndefined();
    expect(parse({})).toBeUndefined();
  });
  test('unlisted configured current model remains separate from reported options, including authoritative empty',()=>{
    expect(parse({models:{currentModelId:first,availableModels:[]}})).toMatchObject({reportedModelIds:[],currentModelId:first,currentModelListed:false,selectionVerified:false});
    expect(parse({models:{currentModelId:first,availableModels:[{modelId:second}]}})).toMatchObject({reportedModelIds:[second],currentModelListed:false});
    expect(parse({models:{currentModelId:'auto',availableModels:[]}})).toBeUndefined();
  });
  test('account/profile/connection race and missing current authority cannot return rows',()=>{
    for (const current of [{...owner,accountId:'fake-B'},{...owner,profileIdentity:'different'},{...owner,generation:'g2'}])
      expect(parse(legacy,current)).toBeUndefined();
    expect(readHermesAcpInventory(legacy,owner,undefined)).toBeUndefined();
  });
});
describe('Hermes exact account admission without profile fallback',()=>{
  const exact={id:'fake-A',provider:'hermes',profileDir:'/synthetic/A',configDir:'/synthetic/A/.hermes'};
  test('implicit default does not ask an account resolver; explicit unknown or mismatched refuses',()=>{
    expect(selectHermesAccount(undefined,()=>{throw Error('must not resolve default');})).toEqual({kind:'default'});
    expect(selectHermesAccount('fake-missing',()=>null)).toEqual({kind:'refused'});
    expect(selectHermesAccount('fake-A',()=>{throw Error('synthetic lookup failed');})).toEqual({kind:'refused'});
    expect(selectHermesAccount('fake-B',()=>exact)).toEqual({kind:'refused'});
    expect(selectHermesAccount('fake-A',()=>({...exact,provider:'not-hermes'}))).toEqual({kind:'refused'});
    expect(selectHermesAccount('',()=>exact)).toEqual({kind:'refused'});
    expect(selectHermesAccount('fake-A',()=>({...exact,configDir:''}))).toEqual({kind:'refused'});
  });
  test('exact lookup preserves original identity, no synthetic credentials or launch proof',()=>{
    const found=selectHermesAccount('fake-A',id=>id==='fake-A'?exact:null);
    expect(found).toEqual({kind:'exact',account:exact});
  });
});


test('ACP client newSession retains legacy inventory only for exact current opt-in scope; no process is started', async()=>{
  let current: HermesInventoryScope | undefined = owner;
  let calls = 0;
  const build = (optIn: boolean) => {
    const client = new AcpClient({
      command: 'synthetic-never-spawn', args: [], cwd: '/synthetic', env: {},
      providerName: 'hermes', label: 'synthetic',
      ...(optIn ? { hermesInventory: { scope: owner, readCurrent: () => current } } : {}),
    });
    // Exercise only the actual response mapping, with an inert RPC seam.
    // No connect(), process launch, provider or actual session.
    Object.assign(client, {
      assertConnected: () => undefined,
      sendRequest: async (method: string) => {
        expect(method).toBe('session/new'); calls++;
        return { sessionId: 'synthetic-session', ...legacy };
      },
    });
    return client;
  };
  expect(await build(false).newSession({cwd:'/synthetic'})).toEqual({ sessionId:'synthetic-session', configOptions:[] });
  const scoped = await build(true).newSession({cwd:'/synthetic'});
  expect(scoped.configOptions).toEqual([]);
  expect(scoped.reportedHermesInventory).toMatchObject({source:'legacy-models',selectionVerified:false,reportedModelIds:[first,second]});
  current={...owner,generation:'g2'};
  expect(await build(true).newSession({cwd:'/synthetic'})).toEqual({sessionId:'synthetic-session',configOptions:[]});
  expect(calls).toBe(3);
});
