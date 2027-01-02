import { readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { withBridge } from './bridge';
import { isUnix } from '../../src/runtime/platform';
import { ACP_DEFAULT_MODEL_ID } from '../../src/providers/acp/provider';
import { BuiltinAcpCliProvider } from '../../src/providers/acp/builtin-cli-provider';
import type { Provider, ProviderEvent } from '../../src/providers/types';
import { check, eventName, observe, roles, record, type Route } from './report';
import { priorityQueue, request, finished } from './scenarios';

// No installed agents or package runners. The child receives the real ACP
// frames and answers with the matching request and native session IDs.
const child = String.raw`
const {appendFileSync,existsSync}=require('node:fs');
const {createInterface}=require('node:readline');
if(process.argv.includes('--help')){console.log('acp Run as an ACP --process-model in-process');process.exit(0);}
if(process.argv[2]==='version'||process.argv.includes('--version')){console.log('1.0.0');process.exit(0);}
const sid=crypto.randomUUID();
const send = msg=>console.log(JSON.stringify({jsonrpc:'2.0',...msg}));
const reply = (id,result={})=>send({id,result});
const update = update=>send({method:'session/update',params:{sessionId:sid,update}});
const text = text=>update({sessionUpdate:'agent_message_chunk',content:{type:'text',text}});
const dir=require('node:path').dirname(process.argv[1]);
const scratch=dir.endsWith('/bin')?require('node:path').dirname(dir):dir;
const log=s=>appendFileSync(scratch+'/events',s+'\n');
let pending,server;
createInterface({input:process.stdin}).on('line',async line=>{
 const {id,method,params}=JSON.parse(line);
 if(id==='permission'){
   const answer=JSON.parse(line).result?.outcome;
   if(answer?.optionId==='deny'||answer?.outcome==='cancelled')log('denied');
   text('ok');
   return reply(pending,{stopReason:'end_turn'});
 }
 if(method==='initialize')return reply(id,{protocolVersion:1,agentCapabilities:{},authMethods:[]});
 if(method==='session/new'){server=params.mcpServers?.find(s=>s.name==='kory');return reply(id,{sessionId:sid,configOptions:[]});}
 if(params.sessionId!==sid)process.exit(9);
 if(method==='session/prompt'){
    const marker=JSON.stringify(params.prompt).match(/probe-[A-Z]/g)?.join();
    log(marker);
    pending=id;
    text('fixture-');
    if(marker==='probe-M'){
      const {readSample}=await import(${JSON.stringify(join(import.meta.dir, 'bridge-client.ts'))});
      update({sessionUpdate:'tool_call',toolCallId:'t1',name:'kory__read_file',status:'in_progress',rawInput:{path:'fixture.txt'}});
      const rawOutput=await readSample(server);
      const terminal={sessionUpdate:'tool_call_update',toolCallId:'t1',status:'completed',rawOutput};
      update(terminal);
      update(terminal);
    }
    if(marker==='probe-F')return send({id,error:{code:-32603,message:'Fixture rejected prompt'}});
    if(marker==='probe-X')return;
    if(marker==='probe-T')return send({id:'permission',method:'session/request_permission',params:{sessionId:sid,toolCall:{toolCallId:'t',kind:'edit',title:'Edit file'},options:[{kind:'allow_once',name:'Allow',optionId:'allow'},{kind:'reject_once',name:'Reject',optionId:'deny'}]}});
    if(marker==='probe-A'){
      const end=Date.now()+5000;
      while(!existsSync(scratch+'/release')&&Date.now()<end)await Bun.sleep(10);
      if(Date.now()>=end)process.exit(8);
    }
    text('ok');
    return reply(id,{stopReason:'end_turn'});
 }
 if(method==='session/cancel'){
   log('cancelled');
   return reply(pending,{stopReason:'cancelled'});
 }
 return reply(id);
});
`;

export async function runAcp(route: Route, provider: Provider, scratch: string) {
  const script = join(scratch, 'agent.cjs');
  writeFileSync(script, child);
  const special = provider.name === 'opencode' || provider.name === 'devin';
  const model = special ? '' : ACP_DEFAULT_MODEL_ID;
  if (provider.name === 'devin') process.env.COGNITION_API_KEY = 'test';
  if (provider instanceof BuiltinAcpCliProvider || special) {
    if (!isUnix()) {
      record(route, {
        role: 'transport',
        layer: 'simulation',
        scenario: 'ACP child',
        outcome: 'blocked',
        reason: 'Executable fixture needs POSIX shebang support',
      });
      return;
    }
    const binary = join(
      scratch,
      'bin',
      provider instanceof BuiltinAcpCliProvider ? provider.spec.binary : provider.name,
    );
    writeFileSync(binary, '#!' + process.execPath + '\n' + child, { mode: 0o700 });
    if (provider instanceof BuiltinAcpCliProvider)
      check(provider.resolveLaunch()?.command === binary, 'ACP did not select scratch executable');
  }
  const log = join(scratch, 'events');
  const release = join(scratch, 'release');
  for (const role of roles) {
    const read = () => readFileSync(log, 'utf8').trim().split('\n');
    await observe(
      route,
      'simulation',
      role,
      'tools',
      async (trace) => {
        writeFileSync(log, '');
        const req = request(role, model, 'M', crypto.randomUUID());
        await withBridge(req, trace, async (answer) => {
          const events = await Array.fromAsync(provider.streamResponse(req));
          trace.push(...events.map(eventName));
          finished(events);
          const tools = events.filter((e) => e.type === 'tool_executed');
          check(
            read().join() === 'probe-M' &&
              tools.length === 1 &&
              tools[0].toolCallId === 't1' &&
              tools[0].toolName === 'kory__read_file' &&
              JSON.parse(tools[0].toolInput ?? '{}').path === 'fixture.txt' &&
              tools[0].toolOutput === answer &&
              !tools[0].isError,
            'Lost, duplicated or incorrect ACP tool result',
          );
        });
      },
      'ACP v1',
    );
    await observe(
      route,
      'simulation',
      role,
      'rejection',
      async (trace) => {
        writeFileSync(log, '');
        const req = request(role, model, 'F', crypto.randomUUID());
        const events = await Array.fromAsync(
          provider.streamResponse({ ...req, nativeToolsDisabled: true }),
        );
        trace.push(...events.map(eventName));
        check(
          read().join() === 'probe-F' &&
            events.some((e) => e.content === 'fixture-') &&
            events.filter((e) => e.type === 'error').length === 1 &&
            !events.some((e) => e.type === 'complete'),
          'ACP prompt error after partial output did not terminate the turn',
        );
      },
      'ACP v1',
    );
    for (const scenario of ['generation', 'native-edit-denied']) {
      await observe(
        route,
        'simulation',
        role,
        scenario,
        async (trace) => {
          writeFileSync(log, '');
          const tools = scenario === 'native-edit-denied';
          const req = request(role, model, tools ? 'T' : 'G', crypto.randomUUID());
          const events = await Array.fromAsync(
            provider.streamResponse({ ...req, nativeToolsDisabled: true }),
          );
          trace.push(...events.map(eventName));
          finished(events);
          check(
            read().join() === (tools ? 'probe-T,denied' : 'probe-G'),
            'Expected prompt or negative permission verdict missing',
          );
          if (tools) trace.push('denied');
        },
        'ACP v1',
      );
    }
    await observe(
      route,
      'simulation',
      role,
      'priority-queue',
      async (trace) => {
        writeFileSync(log, '');
        rmSync(release, { force: true });
        await priorityQueue(role, trace, async (letter, sessionId, hold) => {
          trace.push('run-' + letter);
          const events: ProviderEvent[] = [];
          for await (const e of provider.streamResponse({
            ...request(role, model, letter, sessionId),
            nativeToolsDisabled: true,
          })) {
            trace.push(eventName(e));
            events.push(e);
            if (letter === 'A' && e.content === 'fixture-') {
              await hold();
              writeFileSync(release, '');
            }
          }
          finished(events);
        });
        check(
          read().join() === 'probe-A,probe-D,probe-B,probe-C',
          'ACP received wrong prompts or order',
        );
      },
      'ACP v1',
    );
    await observe(
      route,
      'simulation',
      role,
      'cancel',
      async (trace) => {
        writeFileSync(log, '');
        const stop = new AbortController();
        const events: ProviderEvent[] = [];
        for await (const e of provider.streamResponse({
          ...request(role, model, 'X', crypto.randomUUID()),
          nativeToolsDisabled: true,
          signal: AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]),
        })) {
          events.push(e);
          trace.push(eventName(e));
          if (e.type === 'content_delta') {
            trace.push('abort');
            stop.abort();
          }
        }
        check(
          read().join() === 'probe-X,cancelled' && stop.signal.aborted,
          'Missing matching session/cancel',
        );
        check(
          !events.some((e) => e.type === 'complete' || e.type === 'error'),
          'Cancelled ACP turn reported a terminal response',
        );
        trace.push('cancelled');
      },
      'ACP v1',
    );
  }
}
