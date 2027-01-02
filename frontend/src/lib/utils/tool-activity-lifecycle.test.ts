import { describe, expect, it, afterEach } from 'vitest';
import type { FeedEntryLocal } from '$lib/types';
import type { WSMessage } from '@koryphaios/shared';
import { agentStore } from '$lib/stores/agents.svelte';
import { runStateStore } from '$lib/stores/run-state.svelte';
import { isFeedToolInvocationLive } from './tool-activity-lifecycle';

const owner='fixture-live',other='fixture-other';
const row=(id:string,sessionId=owner,timestamp=15):FeedEntryLocal=>({
  id,type:'tool_call',timestamp,agentId:'worker',agentName:'Worker',glowClass:'',text:'calling',metadata:{sessionId,toolCall:{id,name:'write_file',input:{}}}
});
function snapshot(sessionId:string,runId:string,revision:number,terminal=false) {
  runStateStore.applyEvent({ type:'run.state',sessionId,timestamp:20+revision,payload:{snapshot:{
    sessionId,runId,revision,phase:terminal?'cancelled':'tool_calling',status:terminal?'terminal':'active',
    waitingReason:'',activeAgentIds:terminal?[]:['kory-manager','worker'],startedAt:10,updatedAt:20+revision,
    finishedAt:terminal?20+revision:null,terminalReason:terminal?'cancelled':null
  },transition:null}} as WSMessage);
}
afterEach(()=>{agentStore.clearAgentToolCalls();runStateStore.resetSession(owner);runStateStore.resetSession(other);});
describe('tool icon lifecycle using actual run and agent stores',()=>{
  it('groups only genuinely live children and stops on completion, replay, stop and successor',()=>{
    snapshot(owner,'run-a',1);snapshot(other,'run-other',1);
    const a=row('a'), b=row('b'), wrong=row('a',other);
    agentStore.noteAgentToolCall(owner,'worker',{id:'a',name:'write_file'},{runId:'run-a',observedAt:15});
    const group={...a,type:'tool_group' as const,entries:[a,b]};
    expect(isFeedToolInvocationLive(a)).toBe(true);
    expect(isFeedToolInvocationLive(b)).toBe(false);
    expect(isFeedToolInvocationLive(wrong)).toBe(false);
    expect(isFeedToolInvocationLive(group)).toBe(true);
    expect(isFeedToolInvocationLive({...a,metadata:{...a.metadata,replayed:true}})).toBe(false);
    expect(isFeedToolInvocationLive({...a,metadata:{...a.metadata,turnCompleted:true}})).toBe(false);
    expect(isFeedToolInvocationLive({...a,type:'tool_result'})).toBe(false);
    agentStore.noteAgentToolResult(owner,'worker','a');
    expect(isFeedToolInvocationLive(group)).toBe(false);
    agentStore.noteAgentToolCall(owner,'worker',{id:'b',name:'write_file'},{runId:'run-a',observedAt:15});
    expect(isFeedToolInvocationLive(group)).toBe(true);
    runStateStore.markUserStopped(owner);
    expect(isFeedToolInvocationLive(group)).toBe(false);
    snapshot(owner,'run-a',2,true);snapshot(owner,'run-b',3);
    expect(isFeedToolInvocationLive(group)).toBe(false);
    const fresh=row('b',owner,25);
    agentStore.noteAgentToolCall(owner,'worker',{id:'b',name:'write_file'},{runId:'run-b',observedAt:25});
    expect(isFeedToolInvocationLive(fresh)).toBe(true);
    expect(isFeedToolInvocationLive(group)).toBe(false);
    agentStore.clearAgentToolCalls(owner);
    expect(isFeedToolInvocationLive(fresh)).toBe(false);
  });
});
