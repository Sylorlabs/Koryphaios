import { describe, expect, test } from 'bun:test';
import { trackCodexOpenItem } from '../codex-cli';
import { createIdleAbortSignal } from '../utils';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('silence deadlines never count a running tool call', () => {
  test('a shared idle signal holds while work is in flight, then expires on real silence', async () => {
    let busy = true;
    const idle = createIdleAbortSignal(40, undefined, () => busy);
    await wait(160);
    expect(idle.signal.aborted).toBe(false);
    busy = false;
    await wait(160);
    expect(idle.signal.aborted).toBe(true);
    idle.clear();
  });

  test('without in-flight work the shared idle signal still expires', async () => {
    const idle = createIdleAbortSignal(30);
    await wait(120);
    expect(idle.signal.aborted).toBe(true);
    idle.clear();
  });

  test('codex tracks started tool items until they complete', () => {
    const open = new Set<string>();
    trackCodexOpenItem(open, {
      type: 'item.started',
      item: { id: 'a', type: 'command_execution' },
    });
    trackCodexOpenItem(open, { type: 'item.started', item: { id: 'b', type: 'mcp_tool_call' } });
    trackCodexOpenItem(open, { type: 'item.started', item: { id: 'r', type: 'reasoning' } });
    expect([...open]).toEqual(['a', 'b']);
    trackCodexOpenItem(open, {
      type: 'item.completed',
      item: { id: 'a', type: 'command_execution' },
    });
    expect([...open]).toEqual(['b']);
    trackCodexOpenItem(open, { type: 'turn.completed' });
    expect(open.size).toBe(1);
  });
});
