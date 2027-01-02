import { describe, expect, it, spyOn } from 'bun:test';
import { ProviderRegistry } from '../registry';
import { PROVIDER_AUTH_MODE } from '../constants';
import { withProviderExecutionScope } from '../execution-scope';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import type { spawn } from 'node:child_process';
import type { ProviderConfig, ModelDef, KoryphaiosConfig } from '@koryphaios/shared';
import { OpenCodeCliProvider } from '../opencode-cli';
import type { StreamRequest, ProviderEvent } from '../types';
import type { OpenCodeAccountScope } from '../opencode-account-scope';
import type { resolveCliAccountById } from '../cli-accounts';

const cfg = (id?: string) => ({name:'opencode',activeAccountId:id,authToken:'synthetic-marker',selectedModels:[]} as ProviderConfig);
const mockModel = (id:string, cost?: number) => ({
  id, apiModelId:id, provider:'opencode', costPerMInputTokens:cost, costPerMOutputTokens:cost,
  reasoningLevels:['low'], outputModalities:['text'],
} as ModelDef);
const account = (id:string, home = '/synthetic/' + id) => ({
  id,provider:'opencode',profileDir:home,configDir:home+'/.local/share/opencode',source:'cli-managed',commandArgs:[],
}) as NonNullable<ReturnType<typeof resolveCliAccountById>>;
const request = (accountId:string, model:string): StreamRequest => ({
  accountId, model, messages:[{role:'user',content:'synthetic ping'}],systemPrompt:'',
  reasoningLevel:'low', capabilityProfile:'research-only',
  workingDirectory:'/synthetic/no-real-workspace',
});
type Echo = 'exact' | 'absent' | 'different' | 'reset';
function harness(echo:Echo='exact') {
  const accounts = new Map([['a',account('a')],['b',account('b')]]);
  const rows = new Map<string,ModelDef[]>([['a',[mockModel('vendor/active',0)]],['b',[mockModel('vendor/selected',3)]]]);
  const catalogCalls: OpenCodeAccountScope[] = [];
  const prompts:string[] = [];
  const spawnedHomes:string[] = [];
  let fetchOverride: ((scope:OpenCodeAccountScope)=>Promise<ModelDef[]>) | undefined;
  let configHook: (()=>Promise<void>)|undefined;
  let usageCosts: Array<{amount?:number;currency?:string}|undefined> = [];
  const deps = {
    resolveAccount: (_provider:string,id:string|undefined) => id ? accounts.get(id) ?? null : null,
    findBinary: () => '/synthetic/never-executed-opencode',
    fetch: async (_bin:string,scope:OpenCodeAccountScope) => {
      catalogCalls.push(scope);
      const models = fetchOverride ? await fetchOverride(scope) : rows.get(scope.accountId ?? '') ?? [];
      return { models, source:'api-standalone' as const };
    },
  };
  const fakeSpawn = ((_bin: string, args:string[], options:{env:NodeJS.ProcessEnv}) => {
    expect(args).toEqual(['acp']); spawnedHomes.push(options.env.HOME ?? '');
    let model = 'default';
    const child = Object.assign(new EventEmitter(), {
      stdout:new PassThrough(),stderr:new PassThrough(),exitCode:null as number|null,signalCode:null,
      kill: () => { child.exitCode=0; child.emit('exit',0,null); return true; },
    });
    const emit=(value:unknown)=>queueMicrotask(()=>child.stdout.write(JSON.stringify(value)+'\n'));
    const answer=(id:string,result:unknown)=>emit({jsonrpc:'2.0',id,result});
    const stdin = new Writable({write(chunk,_encoding,callback) {
      const msg=JSON.parse(String(chunk)); const id=msg.id;
      if(msg.method==='initialize') answer(id,{protocolVersion:1,agentCapabilities:{}});
      else if(msg.method==='session/new') answer(id,{sessionId:'synthetic-session',configOptions:[]});
      else if(msg.method==='session/set_config_option') {
        if(msg.params.configId==='model') model=msg.params.value;
        const currentValue=echo==='different'||(echo==='reset'&&msg.params.configId!=='model')?'other':model;
        const response=()=>answer(id,{configOptions:echo==='absent'?[]:[{id:'model',currentValue}]});
        if(configHook) {
          const hook=configHook;configHook=undefined;
          void hook().then(response);
        } else response();
      } else if(msg.method==='session/prompt') {
        prompts.push(model);
        for(const cost of usageCosts) emit({jsonrpc:'2.0',method:'session/update',params:{sessionId:'synthetic-session',update:{sessionUpdate:'usage_update',used:12,cost}}});
        emit({jsonrpc:'2.0',method:'session/update',params:{sessionId:'synthetic-session',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'synthetic response'}}}});
        answer(id,{stopReason:'end_turn'});
      } else if(msg.method==='session/close') answer(id,{});
      callback();
    }});
    return Object.assign(child,{stdin});
  }) as unknown as typeof spawn;
  const config=cfg('a');
  const provider=new OpenCodeCliProvider(config,fakeSpawn,deps);
  return {provider,config,accounts,rows,catalogCalls,prompts,spawnedHomes,setFetch(fn:typeof fetchOverride){fetchOverride=fn;},setConfigHook(fn:typeof configHook){configHook=fn;},setUsageCosts(costs:typeof usageCosts){usageCosts=costs;}};
}

// Use the actual registry with every real provider disabled; only the injected
// V2 OpenCode adapter and inert fallback exist. Stub local account binding,
// not the admission, catalog, ACP configuration or real registry dispatch.
function registryHarness() {
  const h=harness();
  const registry=new ProviderRegistry({providers:Object.fromEntries(Object.keys(PROVIDER_AUTH_MODE).map(name=>[name,{disabled:true}]))} as KoryphaiosConfig);
  registry.registerRemoteProvider(h.provider);
  const fallbackRequests:StreamRequest[]=[];
  registry.registerRemoteProvider({
    name:'openai',config:{name:'openai'},isAvailable:()=>true,listModels:()=>[mockModel('fallback/model')],
    async *streamResponse(req){fallbackRequests.push(req);yield {type:'content_delta',content:'unexpected fallback'};},
  });
  const bind=spyOn(registry,'bindProviderAccount').mockImplementation(async(provider,id)=>
    provider===h.provider&&h.accounts.has(id)?provider:undefined);
  return {...h,registry,bind,fallbackRequests};
}
const turn=async(h:ReturnType<typeof registryHarness>,accountId:string|undefined='b',model='vendor/selected',extra:Partial<StreamRequest>={},preferred:'opencode'|'openai'|undefined='opencode')=>
  Array.fromAsync(h.registry.executeWithRetry({...request(accountId??'',model),accountId,requiredProvider:'opencode',...extra},preferred,['fallback/model']));
function refused(events:ProviderEvent[],h:ReturnType<typeof registryHarness>){
  expect(events.some(event=>event.type==='error')).toBe(true);
  expect(events.some(event=>event.type==='content_delta')).toBe(false);
  expect(events.some(event=>event.type==='retry_scheduled')).toBe(false);
  expect(h.prompts).toEqual([]); expect(h.fallbackRequests).toEqual([]);
}

describe('actual registry + immutable OpenCode B route (no actual CLI/catalog/provider)',()=>{
  it('active A unavailable, explicitly enabled B exactly prompts B, without verifying or switching A',async()=>{
    const h=registryHarness();try{
      h.accounts.delete('a');h.config.selectedModels=['vendor/selected'];
      const events=await turn(h);
      expect(events.some(event=>event.type==='content_delta')).toBe(true);
      expect(h.catalogCalls.map(scope=>scope.accountId)).toEqual(['b']);
      expect(h.spawnedHomes).toEqual(['/synthetic/b']);expect(h.prompts).toEqual(['vendor/selected']);expect(h.fallbackRequests).toEqual([]);
      expect(h.config.activeAccountId).toBe('a');expect(h.config.lastVerifiedAt).toBeUndefined();
      expect((h.registry as unknown as {verificationRecords:Map<string,unknown>}).verificationRecords.has('opencode')).toBe(false);
    }finally{h.bind.mockRestore();}
  });
  it('active A valid but has no enabled B row; B catalog only admits selected B',async()=>{
    const h=registryHarness();try{
      await h.provider.refreshModels();expect(h.provider.listModels().map(row=>row.id)).toEqual(['vendor/active']);
      h.catalogCalls.length=0;h.config.selectedModels=['vendor/selected'];const events=await turn(h);
      expect(events.some(event=>event.type==='content_delta')).toBe(true);
      expect(h.catalogCalls.map(scope=>scope.accountId)).toEqual(['b']);expect(h.prompts).toEqual(['vendor/selected']);
      expect(h.provider.listModels().map(row=>row.id)).toEqual(['vendor/active']);expect(h.config.activeAccountId).toBe('a');
    }finally{h.bind.mockRestore();}
  });
  it('B not globally enabled: no ACP prompt, retry, or fallback',async()=>{
    const h=registryHarness();try{h.config.selectedModels=['vendor/active'];refused(await turn(h),h);
      expect(h.catalogCalls.map(scope=>scope.accountId)).toEqual(['b']);expect(h.spawnedHomes).toEqual([]);
    }finally{h.bind.mockRestore();}
  });
  it('missing B or A-only model refuses, never A/fallback',async()=>{
    const h=registryHarness();try{
      refused(await turn(h,'missing'),h);expect(h.catalogCalls).toEqual([]);
      refused(await turn(h,'b','vendor/active'),h);expect(h.catalogCalls.map(scope=>scope.accountId)).toEqual(['b']);expect(h.spawnedHomes).toEqual([]);
    }finally{h.bind.mockRestore();}
  });
  it('conflicting provider and missing exact adapter seam refuse before binding/probe',async()=>{
    const h=registryHarness();try{
      refused(await turn(h,'b','vendor/selected',{},'openai'),h);
      Object.defineProperty(h.provider,'admitExplicitAccountRoute',{value:undefined});refused(await turn(h),h);
      expect(h.bind).not.toHaveBeenCalled();expect(h.catalogCalls).toEqual([]);expect(h.spawnedHomes).toEqual([]);
    }finally{h.bind.mockRestore();}
  });
  it('disabled/circuit-open route and unsupported media refuse before account preflight',async()=>{
    const h=registryHarness();try{
      h.config.disabled=true;refused(await turn(h),h);h.config.disabled=false;
      const circuits=(h.registry as unknown as {circuitStates:Map<string,unknown>}).circuitStates;
      circuits.set('opencode',{isOpen:true,lastFailure:Date.now(),failures:9});refused(await turn(h),h);circuits.delete('opencode');
      refused(await turn(h,'b','vendor/selected',{messages:[{role:'user',content:[{type:'audio',mediaData:'Zg==',mediaMimeType:'audio/mpeg'}]}]}),h);
      expect(h.catalogCalls).toEqual([]);expect(h.spawnedHomes).toEqual([]);expect(h.bind).not.toHaveBeenCalled();
    }finally{h.bind.mockRestore();}
  });
  it('allowlist revoked during B discovery refuses before ACP',async()=>{
    const h=registryHarness();try{h.config.selectedModels=['vendor/selected'];h.setFetch(async()=>{h.config.selectedModels=['vendor/active'];return [mockModel('vendor/selected')];});
      refused(await turn(h),h);expect(h.spawnedHomes).toEqual([]);
    }finally{h.bind.mockRestore();}
  });
  it('B profile moved during ACP configuration refuses before prompt',async()=>{
    const h=registryHarness();try{h.config.selectedModels=['vendor/selected'];h.setConfigHook(async()=>{h.accounts.set('b',account('b','/synthetic/relocated'));});
      refused(await turn(h),h);expect(h.spawnedHomes).toEqual(['/synthetic/b']);
    }finally{h.bind.mockRestore();}
  });
  it('host allowlist revoked during ACP configuration refuses before prompt',async()=>{
    const h=registryHarness();try{h.config.selectedModels=['vendor/selected'];h.setConfigHook(async()=>{h.config.selectedModels=['vendor/active'];});
      refused(await turn(h),h);expect(h.spawnedHomes).toEqual(['/synthetic/b']);
    }finally{h.bind.mockRestore();}
  });
  it('linked grant wrong chat or account denies before catalog or bind',async()=>{
    const h=registryHarness();try{h.config.activeAccountId='b';
      const scope={sessionId:'chat-b',providers:new Map([['opencode' as const,h.provider]]),assertActive:()=>{}};
      refused(await withProviderExecutionScope(scope,()=>turn(h,'a','vendor/selected',{sessionId:'chat-b'})),h);
      refused(await withProviderExecutionScope(scope,()=>turn(h,'b','vendor/selected',{sessionId:'another-chat'})),h);
      expect(h.bind).not.toHaveBeenCalled();expect(h.catalogCalls).toEqual([]);expect(h.spawnedHomes).toEqual([]);
    }finally{h.bind.mockRestore();}
  });
  it('grant revoked after binding refuses before catalog, no ambient fallback',async()=>{
    const h=registryHarness();try{h.config.activeAccountId='b';let active=true;
      const scope={sessionId:'chat-b',providers:new Map([['opencode' as const,h.provider]]),assertActive(){if(!active)throw Error('revoked');}};
      h.bind.mockImplementation(async()=>{active=false;return h.provider;});
      refused(await withProviderExecutionScope(scope,()=>turn(h,'b','vendor/selected',{sessionId:'chat-b'})),h);
      expect(h.catalogCalls).toEqual([]);expect(h.spawnedHomes).toEqual([]);
    }finally{h.bind.mockRestore();}
  });
  it('matching grant admits only its distinct scoped B adapter, no global A probe or verification',async()=>{
    const h=registryHarness();const granted=harness();h.bind.mockRestore();
    granted.config.activeAccountId='b';granted.config.selectedModels=['vendor/selected'];
    const scope={sessionId:'chat-b',providers:new Map([['opencode' as const,granted.provider]]),assertActive:()=>{}};
    const events=await withProviderExecutionScope(scope,()=>turn(h,'b','vendor/selected',{sessionId:'chat-b'}));
    expect(events.some(event=>event.type==='content_delta')).toBe(true);
    expect(granted.catalogCalls.map(scope=>scope.accountId)).toEqual(['b']);expect(granted.prompts).toEqual(['vendor/selected']);
    expect(h.catalogCalls).toEqual([]);expect(h.prompts).toEqual([]);expect(h.config.activeAccountId).toBe('a');expect(h.config.lastVerifiedAt).toBeUndefined();
  });
  it('B catalog generation replaced during ACP configuration refuses before prompt',async()=>{
    const h=registryHarness();try{h.config.selectedModels=['vendor/selected'];h.setConfigHook(async()=>{h.config.activeAccountId='b';await h.provider.refreshModels(true);h.config.activeAccountId='a';});
      refused(await turn(h),h);expect(h.catalogCalls.map(scope=>scope.accountId)).toEqual(['b','b']);expect(h.spawnedHomes).toEqual(['/synthetic/b']);
    }finally{h.bind.mockRestore();}
  });
  it('independent A catalog refresh does not change B admitted generation',async()=>{
    const h=registryHarness();try{h.config.selectedModels=['vendor/selected'];h.setConfigHook(async()=>{await h.provider.refreshModels(true);});
      const events=await turn(h);expect(events.some(event=>event.type==='content_delta')).toBe(true);
      expect(h.catalogCalls.map(scope=>scope.accountId)).toEqual(['b','a']);expect(h.prompts).toEqual(['vendor/selected']);expect(h.spawnedHomes).toEqual(['/synthetic/b']);
    }finally{h.bind.mockRestore();}
  });
  it('combined: B-only exact account and late invalid currency preserve unknown final USD, no fallback',async()=>{
    const h=registryHarness();try{
      h.config.selectedModels=['vendor/selected'];
      h.setUsageCosts([{currency:'USD',amount:2.5},{currency:'EUR',amount:99},undefined]);
      const events=await turn(h);
      expect(events.some(event=>event.type==='content_delta')).toBe(true);
      expect(events.filter(event=>event.type==='usage_update').every(event=>event.type==='usage_update'&&event.reportedCostUsd===undefined)).toBe(true);
      expect(h.catalogCalls.map(scope=>scope.accountId)).toEqual(['b']);
      expect(h.spawnedHomes).toEqual(['/synthetic/b']);
      expect(h.prompts).toEqual(['vendor/selected']);expect(h.fallbackRequests).toEqual([]);
      expect(h.config.activeAccountId).toBe('a');expect(h.config.lastVerifiedAt).toBeUndefined();
    }finally{h.bind.mockRestore();}
  });
  it('combined: B-only exact route recovers explicit new USD 0 with no interim cost',async()=>{
    const h=registryHarness();try{
      h.config.selectedModels=['vendor/selected'];
      h.setUsageCosts([{currency:'EUR',amount:99},{currency:'USD',amount:0}]);
      const events=await turn(h);
      const cost=events.filter(event=>event.type==='usage_update').map(event=>event.type==='usage_update'?event.reportedCostUsd:undefined).filter(value=>value!==undefined);
      expect(cost).toEqual([0]);expect(h.prompts).toEqual(['vendor/selected']);
      expect(h.spawnedHomes).toEqual(['/synthetic/b']);expect(h.fallbackRequests).toEqual([]);
      expect(h.config.activeAccountId).toBe('a');
    }finally{h.bind.mockRestore();}
  });
  it('ordinary no-account default route remains old resolver + exact default model',async()=>{
    const h=registryHarness();try{h.config.activeAccountId=undefined;h.rows.set('',[mockModel('vendor/default')]);await h.provider.refreshModels();
      const events=await turn(h,undefined,'vendor/default',{accountId:undefined});
      expect(events.some(event=>event.type==='content_delta')).toBe(true);expect(h.prompts).toEqual(['vendor/default']);expect(h.bind).not.toHaveBeenCalled();expect(h.fallbackRequests).toEqual([]);
    }finally{h.bind.mockRestore();}
  });
});
