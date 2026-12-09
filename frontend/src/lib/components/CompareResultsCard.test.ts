// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/svelte';
import { afterEach, describe, expect, it } from 'vitest';
import CompareResultsCard from './CompareResultsCard.svelte';
import type { CompareGroupView } from '$lib/utils/compare-groups';

afterEach(() => cleanup());

const group: CompareGroupView = {
  groupId: 'auth-models',
  task: 'Implement auth',
  anchorId: 'row-1',
  finished: true,
  attempts: [
    {
      callId: 'a',
      attempt: 1,
      routedModel: 'openai:gpt-5',
      status: 'completed',
      durationMs: 64_000,
      summary: 'Added login route.',
    },
    {
      callId: 'b',
      attempt: 2,
      requestedModel: 'anthropic:claude-x',
      status: 'failed',
      durationMs: null,
      summary: 'rate limited',
    },
  ],
  critic: { status: 'completed', outcome: 'passed', ranking: '1. Attempt 1 2. Attempt 2' },
};

describe('compare results card', () => {
  it('groups every attempt with model, status, duration and summary, plus the critic ranking', () => {
    render(CompareResultsCard, { group });
    const card = screen.getByTestId('compare-results-card');
    expect(card.getAttribute('data-group-id')).toBe('auth-models');
    const attempts = within(card).getAllByTestId('compare-attempt');
    expect(attempts).toHaveLength(2);
    expect(attempts[0].textContent).toContain('openai:gpt-5');
    expect(attempts[0].textContent).toContain('Completed');
    expect(attempts[0].textContent).toContain('1m 4s');
    expect(attempts[0].textContent).toContain('Added login route.');
    expect(attempts[1].textContent).toContain('anthropic:claude-x');
    expect(attempts[1].textContent).toContain('Failed');
    expect(within(card).getByTestId('compare-critic').textContent).toContain(
      '1. Attempt 1 2. Attempt 2',
    );
  });

  it('says plainly when no critic ranked the group', () => {
    render(CompareResultsCard, { group: { ...group, critic: undefined } });
    expect(screen.getByText('No Critic ranked this group.')).toBeTruthy();
  });
});
