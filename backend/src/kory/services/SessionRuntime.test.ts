import { describe, expect, test } from 'bun:test';
import { SessionRuntime, SessionRuntimeRegistry } from './SessionRuntime';

function startChild(runtime: SessionRuntime, agentId: string) {
  return runtime.asyncChildren.start({
    agentId,
    task: 'Review the diff',
    abort: new AbortController(),
  });
}

describe('SessionRuntime disposal', () => {
  test('aborts a background worker that is still running', () => {
    const runtime = new SessionRuntime();
    const child = startChild(runtime, 'child-running');
    runtime.dispose();
    expect(child.abort.signal.aborted).toBe(true);
  });

  test('aborts running workers when the registry disposes the chat', () => {
    const registry = new SessionRuntimeRegistry();
    const child = startChild(registry.get('session-1'), 'child-registry');
    registry.dispose('session-1');
    expect(child.abort.signal.aborted).toBe(true);
    expect(registry.has('session-1')).toBe(false);
  });

  test('leaves a finished worker alone', () => {
    const runtime = new SessionRuntime();
    const child = startChild(runtime, 'child-finished');
    runtime.asyncChildren.settle('child-finished', { status: 'completed', result: 'done' });
    runtime.dispose();
    expect(child.abort.signal.aborted).toBe(false);
  });
});
