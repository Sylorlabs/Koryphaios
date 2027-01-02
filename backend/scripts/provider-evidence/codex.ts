import type { Provider, ProviderSteeringOutcome } from '../../src/providers/types';
import { check, eventName, observe, type Route, roles } from './report';
import { request, finished } from './scenarios';

// Reject any replacement turn or correction aimed at another thread or input.
export const appServer = String.raw`
if(args.includes('app-server')){
  const send=message=>console.log(JSON.stringify(message));
  const threadId='t',turnId='a';
  let started=false,steered=false;
  for await(const line of require('node:readline').createInterface({input:process.stdin})){
    const {id,method,params:p}=JSON.parse(line);
    const reply=result=>send({id,result});
    const notify=(method,data)=>send({method,params:{threadId,turnId,...data}});
    if(method==='initialize')reply({userAgent:'Koryphaios/0.174.0 (fixture)'});
    if(method==='thread/start'){
      if(!p.ephemeral||p.sandbox!=='read-only'||p.approvalPolicy!=='never')process.exit(5);
      reply({thread:{id:threadId,ephemeral:true},model:p.model,approvalPolicy:'never',sandbox:{type:'readOnly'}});
    }
    if(method==='turn/start'){
      if(started||p.threadId!==threadId||JSON.stringify(p.input).match(/probe-[A-Z]/g)?.join()!=='probe-A')process.exit(6);
      started=true;
      reply({turn:{id:turnId}});
    }
    if(method==='turn/steer'){
      if(!started||steered||p.threadId!==threadId||p.expectedTurnId!==turnId||
        p.clientUserMessageId!=='command-D'||p.input[0].text!=='probe-D')process.exit(7);
      steered=true;
      reply({turnId});
      notify('item/started',{item:{id:'user',type:'userMessage',clientId:p.clientUserMessageId,content:p.input}});
      notify('item/completed',{item:{type:'agentMessage',id:'answer',text:'fixture-ok'}});
      notify('turn/completed',{turn:{id:turnId,status:'completed'}});
    }
  }
  process.exit(0);
}
`;

export async function runCodex(route: Route, adapter: Provider, model: string) {
  for (const role of roles)
    await observe(
      route,
      'simulation',
      role,
      'native-steer',
      async (trace) => {
        const req = request(role, model, 'A', crypto.randomUUID());
        const deliveries: Promise<ProviderSteeringOutcome>[] = [];
        req.onSteeringReady = (handle) => {
          trace.push(handle ? 'ready' : 'closed');
          if (!handle) return;
          deliveries.push(
            handle.steer({
              id: 'command-D',
              text: 'probe-D',
              onAccepted: () => trace.push('accepted'),
              onDelivered: () => trace.push('delivered'),
            }),
          );
        };
        const events = [];
        for await (const e of adapter.streamResponse(req)) {
          events.push(e);
          trace.push(eventName(e));
        }
        finished(events);
        check(
          deliveries.length === 1 &&
            (await deliveries[0]) === 'delivered' &&
            trace.filter((x) => ['ready', 'accepted', 'delivered', 'closed'].includes(x)).join() ===
              'ready,accepted,delivered,closed',
          'Expected one acknowledged and correlated correction on A',
        );
      },
      'simulated 0.174.0',
    );
}
