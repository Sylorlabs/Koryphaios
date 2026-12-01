import { describe, expect, it } from 'bun:test';
import { nextStepFromToolCall, nextStepReply, parseNextStep } from './next-step';

const input = { question: 'Apply the fix?', options: ['Yes, fix it', 'Not now'] };

describe('next-step buttons', () => {
  it('keeps the recommendation first and accepts { label } options', () => {
    expect(parseNextStep({ ...input, options: [{ label: 'Yes' }, 'yes', ' No '] })).toEqual({
      ok: true,
      nextStep: { question: 'Apply the fix?', options: ['Yes', 'No'] },
    });
  });

  it('refuses a missing question, no options, too many, or an essay as a label', () => {
    for (const bad of [
      { options: ['A'] },
      { question: 'Q?', options: [] },
      { question: 'Q?', options: ['a', 'b', 'c', 'd'] },
      { question: 'Q?', options: ['x'.repeat(41)] },
      { question: 'q'.repeat(141), options: ['a'] },
    ]) {
      expect(parseNextStep(bad).ok).toBe(false);
    }
  });

  it('reads the call under every name a provider records', () => {
    for (const name of [
      'suggest_next_step',
      'kory__suggest_next_step',
      'mcp__kory__kory__suggest_next_step',
      'kory.kory__suggest_next_step',
    ]) {
      expect(nextStepFromToolCall(name, input)?.options).toEqual(input.options);
    }
    expect(
      nextStepFromToolCall('call_mcp_tool', {
        ServerName: 'kory',
        ToolName: 'kory__suggest_next_step',
        Arguments: JSON.stringify(input),
      })?.question,
    ).toBe(input.question);
  });

  it('ignores other tools, including a third-party tool with the same name', () => {
    expect(nextStepFromToolCall('ask_user', input)).toBeNull();
    expect(nextStepFromToolCall('mcp__other__suggest_next_step', input)).toBeNull();
    expect(
      nextStepFromToolCall('call_mcp_tool', {
        server_name: 'other',
        tool_name: 'suggest_next_step',
        arguments: input,
      }),
    ).toBeNull();
  });

  it('quotes the question in the reply so the agent knows what was decided', () => {
    expect(nextStepReply(input, 'Not now')).toBe('> Apply the fix?\n\nNot now');
  });
});
