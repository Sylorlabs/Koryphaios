// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import NextStepCard from './NextStepCard.svelte';
import type { FeedEntryLocal } from '$lib/types';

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
