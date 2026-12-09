import { describe, expect, it } from 'bun:test';
import { planChatModeChange, type ChatModeState } from './chat-mode';

const open: ChatModeState = { interactionMode: 'act', agentMode: 'auto' };

describe('chat modes an agent may change', () => {
  it('lets an agent enter Plan and later leave the Plan it entered', () => {
    const entered = planChatModeChange(open, { interactionMode: 'plan' }, {});
    expect(entered.change).toEqual({ interactionMode: 'plan' });
    const left = planChatModeChange(
      { ...open, interactionMode: 'plan' },
      { interactionMode: 'act' },
      entered.choices,
    );
    expect(left.change).toEqual({ interactionMode: 'act' });
    expect(left.choices.plan).toBe(false);
  });

  it('never leaves a Plan the user chose', () => {
    expect(() =>
      planChatModeChange({ ...open, interactionMode: 'plan' }, { interactionMode: 'act' }, {}),
    ).toThrow('user put this chat in Plan');
  });

  it('picks an agent mode on Auto but does not override the user', () => {
    expect(planChatModeChange(open, { agentMode: 'multi' }, {}).change).toEqual({
      agentMode: 'multi',
    });
    expect(() =>
      planChatModeChange({ ...open, agentMode: 'single' }, { agentMode: 'multi' }, {}),
    ).toThrow('user set this chat');
  });

  it('changes nothing for the current mode and rejects unknown values', () => {
    expect(planChatModeChange(open, { interactionMode: 'act' }, {}).change).toEqual({});
    expect(() => planChatModeChange(open, { interactionMode: 'yolo' }, {})).toThrow('act');
    expect(() => planChatModeChange(open, {}, {})).toThrow('Provide');
  });
});
