import { beforeEach, describe, expect, it } from 'vitest';
import { getAgentCurrentTool, noteAgentToolCall, noteAgentToolResult, isAgentToolInvocationLive, clearAgentToolCalls, markAgentStopped } from './agents.svelte';

describe('agent current-tool derivation', () => {
  it('sets the current tool on tool_call and clears it on tool_result', () => {
    noteAgentToolCall('s1', 'w1', { id: 'c1', name: 'bash', input: { command: 'ls' } });
    expect(getAgentCurrentTool('s1', 'w1')).toEqual({ name: 'bash', input: { command: 'ls' } });
    noteAgentToolResult('s1', 'w1', 'c1');
    expect(getAgentCurrentTool('s1', 'w1')).toBeUndefined();
  });

  it('tracks the latest in-flight call and is isolated per session/agent', () => {
    noteAgentToolCall('s1', 'w1', { id: 'a', name: 'grep' });
    noteAgentToolCall('s1', 'w1', { id: 'b', name: 'read_file' });
    noteAgentToolCall('s2', 'w1', { id: 'x', name: 'bash' });
    noteAgentToolCall('s1', 'w2', { id: 'y', name: 'edit_file' });
    noteAgentToolResult('s1', 'w1', 'b');
    expect(getAgentCurrentTool('s1', 'w1')).toEqual({ name: 'grep', input: undefined });
    expect(getAgentCurrentTool('s2', 'w1')).toEqual({ name: 'bash', input: undefined });
    expect(getAgentCurrentTool('s1', 'w2')).toEqual({ name: 'edit_file', input: undefined });
    noteAgentToolResult('s1', 'w1', 'a');
    noteAgentToolResult('s2', 'w1', 'x');
    noteAgentToolResult('s1', 'w2', 'y');
  });

  it('ignores events without a sessionId', () => {
    noteAgentToolCall(undefined, 'w1', { id: 'z', name: 'bash' });
    noteAgentToolResult(undefined, 'w1', 'z');
    expect(getAgentCurrentTool(undefined, 'w1')).toBeUndefined();
  });
});

describe('exact per-invocation activity proof', () => {
  it('does not animate a reused id across old runs, owners, stale rows, or after completion', () => {
    clearAgentToolCalls();
    noteAgentToolCall('live-chat','worker',{id:'a',name:'write_file'},{runId:'run1',observedAt:100});
    noteAgentToolCall('live-chat','worker',{id:'a',name:'write_file',input:{path:'a'}},{runId:'run1',observedAt:101});
    noteAgentToolCall('live-chat','worker',{id:'b',name:'read_file'},{runId:'run1',observedAt:102});
    expect(isAgentToolInvocationLive('live-chat','worker','a','run1',100)).toBe(true);
    expect(isAgentToolInvocationLive('live-chat','worker','a','run1',101)).toBe(true);
    for (const [session,agent,id,run,time] of [['other','worker','a','run1',100],['live-chat','other','a','run1',100],['live-chat','worker','other','run1',100],['live-chat','worker','a','run0',100],['live-chat','worker','a','run1',99]] as const)
      expect(isAgentToolInvocationLive(session,agent,id,run,time)).toBe(false);
    noteAgentToolResult('live-chat','worker','a');
    expect(isAgentToolInvocationLive('live-chat','worker','a','run1',100)).toBe(false);
    expect(isAgentToolInvocationLive('live-chat','worker','b','run1',102)).toBe(true);
    markAgentStopped('live-chat','worker');
    expect(isAgentToolInvocationLive('live-chat','worker','b','run1',102)).toBe(false);
    noteAgentToolCall('live-chat','worker',{id:'a',name:'write_file'},{runId:'run2',observedAt:200});
    expect(isAgentToolInvocationLive('live-chat','worker','a','run1',100)).toBe(false);
    expect(isAgentToolInvocationLive('live-chat','worker','a','run2',200)).toBe(true);
    clearAgentToolCalls('live-chat');
    expect(isAgentToolInvocationLive('live-chat','worker','a','run2',200)).toBe(false);
    noteAgentToolCall('live-chat','worker',{id:'a',name:'write_file'});
    expect(isAgentToolInvocationLive('live-chat','worker','a','run2',200)).toBe(false);
    clearAgentToolCalls();
  });
});
