// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import NextStepCard from './NextStepCard.svelte';
import type { FeedEntryLocal } from '$lib/types';

function row(
  type: FeedEntryLocal['type'],
  metadata?: FeedEntryLocal['metadata'],
): FeedEntryLocal {
  return {
    id: `row-${type}`,
    timestamp: 1,
    type,
    agentId: 'kory-manager',
    agentName: 'Kory',
    glowClass: '',
    text: '',
    metadata,
  };
}

const feed: FeedEntryLocal[] = [
  {
    id: 'row',
    timestamp: 1,
    type: 'tool_result',
    agentId: 'kory-manager',
    agentName: 'Kory',
    glowClass: '',
    text: '',
    metadata: {
      toolCall: {
        id: 'call-card',
        name: 'kory__suggest_next_step',
        input: { question: 'Apply the fix?', options: ['Yes, fix it', 'Not now'] },
      },
    },
  },
];

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('NextStepCard', () => {
  it('sends the chosen answer with the question it answers', async () => {
    const onChoose = vi.fn(() => true);
    render(NextStepCard, { sessionId: 's1', feed, busy: false, onChoose });
    await fireEvent.click(screen.getByRole('button', { name: 'Yes, fix it' }));
    expect(onChoose).toHaveBeenCalledWith('> Apply the fix?\n\nYes, fix it');
  });

  it('stays hidden while the chat is busy', () => {
    render(NextStepCard, { sessionId: 's1', feed, busy: true, onChoose: vi.fn() });
    expect(screen.queryByTestId('next-step-card')).toBeNull();
  });

  it('records an auto reply in place instead of starting a turn', async () => {
    const autoFeed = [
      row('tool_result', {
        toolCall: {
          id: 'call-auto',
          name: 'suggest_next_step',
          input: {
            question: 'Apply the fix?',
            options: [{ label: 'Not now', autoReply: 'Understood, leaving it as is.' }],
          },
        },
        toolResult: { callId: 'call-auto', isError: false },
      }),
      row('content'),
    ];
    const onChoose = vi.fn(() => true);
    const onAutoReply = vi.fn(() => true);
    render(NextStepCard, { sessionId: 's1', feed: autoFeed, busy: false, onChoose, onAutoReply });
    await fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    // The agent already wrote the answer: no turn, no question prefix.
    expect(onAutoReply).toHaveBeenCalledWith('Understood, leaving it as is.');
    expect(onChoose).not.toHaveBeenCalled();
  });

  it('falls back to sending when the host has no in-place path', async () => {
    const autoFeed = [
      row('tool_result', {
        toolCall: {
          id: 'call-auto-2',
          name: 'suggest_next_step',
          input: {
            question: 'Apply the fix?',
            options: [{ label: 'Not now', autoReply: 'Understood.' }],
          },
        },
        toolResult: { callId: 'call-auto-2', isError: false },
      }),
      row('content'),
    ];
    const onChoose = vi.fn(() => true);
    render(NextStepCard, { sessionId: 's1', feed: autoFeed, busy: false, onChoose });
    await fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    expect(onChoose).toHaveBeenCalledWith('Understood.');
  });

  it('remembers a dismissal for that chat only, without sending anything', async () => {
    const onChoose = vi.fn();
    const first = render(NextStepCard, { sessionId: 's1', feed, busy: false, onChoose });
    await fireEvent.click(screen.getByRole('button', { name: 'Dismiss suggestion' }));
    expect(screen.queryByTestId('next-step-card')).toBeNull();
    first.unmount();
    const again = render(NextStepCard, { sessionId: 's1', feed, busy: false, onChoose });
    expect(screen.queryByTestId('next-step-card')).toBeNull();
    again.unmount();
    render(NextStepCard, { sessionId: 's2', feed, busy: false, onChoose });
    expect(screen.getByTestId('next-step-card')).toBeTruthy();
    expect(onChoose).not.toHaveBeenCalled();
  });
});
