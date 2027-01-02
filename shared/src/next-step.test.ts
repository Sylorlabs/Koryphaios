import { describe, expect, it } from 'bun:test';
import {
  isAutoReply,
  nextStepFromToolCall,
  nextStepOptionLabel,
  nextStepOptionReply,
  nextStepReply,
  parseNextStep,
  type NextStep,
} from './next-step';

const input = { question: 'Apply the fix?', options: ['Yes, fix it', 'Not now'] };

describe('next-step buttons', () => {
  it('keeps the recommendation first and accepts { label } options', () => {
    expect(parseNextStep({ ...input, options: [{ label: 'Yes' }, 'yes', ' No '] })).toEqual({
      ok: true,
      nextStep: {
        question: 'Apply the fix?',
        options: [
          { label: 'Yes', mode: 'reply', reply: 'Yes' },
          { label: 'No', mode: 'reply', reply: 'No' },
        ],
      },
    });
  });

  it('marks only an option that carries its own text as an auto reply', () => {
    const parsed = parseNextStep({
      question: 'Apply the fix?',
      options: ['Yes, fix it', { label: 'Not now', autoReply: 'Understood, leaving it as is.' }],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const [yes, notNow] = parsed.nextStep.options;
    expect(yes && isAutoReply(yes)).toBe(false);
    expect(notNow && isAutoReply(notNow)).toBe(true);
    // The label is what the button says. The reply is what gets recorded.
    expect(notNow && nextStepOptionLabel(notNow)).toBe('Not now');
    expect(notNow && nextStepOptionReply(notNow)).toBe('Understood, leaving it as is.');
  });

  it('refuses a missing question, no options, too many, or an essay as a label', () => {
    for (const bad of [
      { options: ['A'] },
      { question: 'Q?', options: [] },
      { question: 'Q?', options: ['a', 'b', 'c', 'd'] },
      { question: 'Q?', options: ['x'.repeat(41)] },
      { question: 'q'.repeat(141), options: ['a'] },
      // An auto reply is agent-written text that lands in the transcript, so it
      // is bounded too.
      { question: 'Q?', options: [{ label: 'a', autoReply: 'x'.repeat(281) }] },
    ]) {
      expect(parseNextStep(bad).ok).toBe(false);
    }
  });

  it('ignores a blank auto reply instead of recording an empty message', () => {
    const parsed = parseNextStep({
      question: 'Q?',
      options: [{ label: 'Not now', autoReply: '  ' }],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.nextStep.options[0]).toEqual({
      label: 'Not now',
      mode: 'reply',
      reply: 'Not now',
    });
  });

  it('reads the call under every name a provider records', () => {
    for (const name of [
      'suggest_next_step',
      'kory__suggest_next_step',
      'mcp__kory__kory__suggest_next_step',
      'kory.kory__suggest_next_step',
    ]) {
      expect(nextStepFromToolCall(name, input)?.options.map(nextStepOptionLabel)).toEqual(
        input.options,
      );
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
    const parsed = parseNextStep(input);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(nextStepReply(parsed.nextStep, parsed.nextStep.options[1]!)).toBe(
      '> Apply the fix?\n\nNot now',
    );
  });

  it('records an auto reply verbatim, without re-asking the question', () => {
    const step: NextStep = {
      question: 'Apply the fix?',
      options: [{ label: 'Not now', mode: 'autoReply', reply: 'Leaving it as is.' }],
    };
    // Quoting the question here would read as a new request, but the agent has
    // already answered: the click is the answer, not a fresh turn.
    expect(nextStepReply(step, step.options[0]!)).toBe('Leaving it as is.');
  });
});
