import { describe, expect, it } from 'bun:test';
import { createIdleAbortSignal } from '../providers/utils';
import { serializeCodexMcpProfile } from '../providers/cli-bridges';
import { beginUserWait, turnTimeout } from './user-wait';

describe('turn deadlines while a chat waits on its user', () => {
  it('stops the clock for the whole wait and resumes with the time that was left', async () => {
    let fired = 0;
    const timeout = turnTimeout('chat-wait', 80, () => fired++);
    await Bun.sleep(30);
    const answered = beginUserWait('chat-wait');
    await Bun.sleep(150);
    expect(fired).toBe(0);
    answered();
    await Bun.sleep(15);
    expect(fired).toBe(0);
    await Bun.sleep(100);
    expect(fired).toBe(1);
    timeout.clear();
  });

  it('does not start a clock armed while the question is already open', async () => {
    let fired = 0;
    const answered = beginUserWait('chat-open');
    const timeout = turnTimeout('chat-open', 20, () => fired++);
    await Bun.sleep(60);
    expect(fired).toBe(0);
    answered();
    answered();
    await Bun.sleep(60);
    expect(fired).toBe(1);
    timeout.clear();
  });

  it('leaves other chats and cleared clocks alone', async () => {
    const fired: string[] = [];
    const other = turnTimeout('chat-b', 20, () => fired.push('b'));
    const cleared = turnTimeout('chat-a', 20, () => fired.push('a'));
    const answered = beginUserWait('chat-a');
    cleared.clear();
    answered();
    await Bun.sleep(60);
    expect(fired).toEqual(['b']);
    other.clear();
  });

  it('keeps a provider idle signal alive during a question', async () => {
    const idle = createIdleAbortSignal(30, 'chat-idle');
    const answered = beginUserWait('chat-idle');
    idle.reset();
    await Bun.sleep(80);
    expect(idle.signal.aborted).toBe(false);
    answered();
    await Bun.sleep(80);
    expect(idle.signal.aborted).toBe(true);
    idle.clear();
  });

  it('tells Codex to wait for a Kory tool as long as the bridge does', () => {
    const profile = serializeCodexMcpProfile([
      { name: 'kory', transport: 'stdio', command: 'bun', args: [] },
    ] as never);
    expect(profile).toContain('tool_timeout_sec = 2700');
  });
});
