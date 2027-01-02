import { describe, expect, it } from 'bun:test';
import { createIdleAbortSignal } from '../providers/utils';
import { serializeCodexMcpProfile } from '../providers/cli-bridges';
import { beginUserWait, idleTurnTimeout, turnTimeout } from './user-wait';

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
    expect(profile).toContain('tool_timeout_sec = 86400');
  });
});

describe('idleTurnTimeout', () => {
  it('lets a turn that keeps showing activity run past the idle window', async () => {
    let fired = 0;
    const timeout = idleTurnTimeout('idle-busy', 50, () => fired++);
    for (let i = 0; i < 6; i++) {
      await Bun.sleep(25);
      timeout.reset();
    }
    expect(fired).toBe(0);
    await Bun.sleep(90);
    expect(fired).toBe(1);
    timeout.clear();
  });

  it('ends a turn that goes silent, once', async () => {
    let fired = 0;
    idleTurnTimeout('idle-silent', 30, () => fired++);
    await Bun.sleep(120);
    expect(fired).toBe(1);
  });

  it('keeps an open tool call alive but still honours the ceiling', async () => {
    let fired = 0;
    let open = true;
    const timeout = idleTurnTimeout('idle-tool', 30, () => fired++, {
      ceilingMs: 150,
      deferWhile: () => open,
    });
    await Bun.sleep(100);
    expect(fired).toBe(0);
    await Bun.sleep(120);
    expect(fired).toBe(1);
    open = false;
    timeout.clear();
  });

  it('is not revived by a late reset after clear', async () => {
    let fired = 0;
    const timeout = idleTurnTimeout('idle-late', 20, () => fired++);
    timeout.clear();
    timeout.reset();
    await Bun.sleep(60);
    expect(fired).toBe(0);
  });

  it('does not let activity extend a fixed policy cap', async () => {
    let fired = 0;
    const timeout = idleTurnTimeout('idle-fixed', 40, () => fired++, { fixed: true });
    for (let i = 0; i < 4; i++) {
      await Bun.sleep(15);
      timeout.reset();
    }
    await Bun.sleep(20);
    expect(fired).toBe(1);
  });
});

it('no turn time limit is on by default', async () => {
  const { SANDBOX_PRESETS } = await import('@koryphaios/shared');
  const { AGENT } = await import('../constants');
  expect(AGENT.PROCESS_TASK_TIMEOUT_MS).toBe(0);
  for (const policy of Object.values(SANDBOX_PRESETS)) expect(policy.maxRuntimeSeconds).toBe(0);
});
