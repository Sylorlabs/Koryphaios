import { describe, expect, it } from 'vitest';
import type { FeedEntryLocal } from '$lib/types';
import { pendingNextStep } from './pending-next-step';

function row(type: FeedEntryLocal['type'], metadata: Record<string, unknown> = {}): FeedEntryLocal {
  return {
    id: `row-${Math.random()}`,
    timestamp: 1,
    type,
    agentId: 'kory-manager',
    agentName: 'Kory',
    glowClass: '',
    text: '',
    metadata,
  };
}

const call = {
  id: 'call-1',
  name: 'suggest_next_step',
  input: { question: 'Apply the fix?', options: ['Yes', 'Not now'] },
};

describe('pendingNextStep', () => {
  it('offers the buttons of the latest turn', () => {
    const feed = [
      row('user_message'),
      row('tool_result', { toolCall: call, toolResult: { callId: 'call-1', isError: false } }),
      row('content'),
    ];
    // Options are normalized to { label, mode, reply }, so compare against the
    // parsed step rather than the raw tool input.
    const step = pendingNextStep(feed);
    expect(step?.key).toBe('call-1');
    expect(step?.step.question).toBe('Apply the fix?');
    expect(step?.step.options.map((option) => option.label)).toEqual(['Yes', 'Not now']);
  });

  it('retires them once the user has sent anything', () => {
    expect(
      pendingNextStep([row('tool_result', { toolCall: call }), row('user_message')]),
    ).toBeNull();
  });

  it('draws nothing for a refused call, even when its start row is still there', () => {
    const feed = [
      row('user_message'),
      row('tool_call', { toolCall: call }),
      row('tool_result', { toolResult: { callId: 'call-1', isError: true } }),
    ];
    expect(pendingNextStep(feed)).toBeNull();
  });

  it('retires them when a later turn runs without a user message', () => {
    const feed = [
      row('tool_result', { toolCall: call, turnMessageId: 'turn-1' }),
      row('content', { turnMessageId: 'turn-2' }),
    ];
    expect(pendingNextStep(feed)).toBeNull();
  });

  it('ignores sub-agent rows', () => {
    expect(pendingNextStep([row('tool_result', { toolCall: call, isSubAgent: true })])).toBeNull();
  });
});
