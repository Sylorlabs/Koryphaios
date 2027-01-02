// @vitest-environment happy-dom
import { render, screen } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ThinkingBlock from './ThinkingBlock.svelte';

function stopwatchText(container: HTMLElement): string | undefined {
  return container.querySelector('.stopwatch')?.textContent?.trim();
}

describe('ThinkingBlock observed timing', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('shows observed reasoning without a browser-clock estimate before the first measurement', async () => {
    const { container, rerender } = render(ThinkingBlock, {
      props: { text: 'Preparing', agentName: 'Kory', thinkingStartedAt: Date.now() - 60_000 },
    });
    await vi.advanceTimersByTimeAsync(16_000);
    expect(screen.getByText('Thinking…')).toBeTruthy();
    expect(stopwatchText(container)).toBeUndefined();

    await rerender({ finalized: true });
    expect(stopwatchText(container)).toBe('· time unknown');
  });

  it('advances on measured events, stays steady during silence, and finishes at the same value', async () => {
    const { container, rerender } = render(ThinkingBlock, {
      props: { text: 'Starting', agentName: 'Kory', durationMs: 425 },
    });
    expect(stopwatchText(container)).toBe('425ms');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(stopwatchText(container)).toBe('425ms');

    await rerender({ text: 'Continuing', durationMs: 810 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(screen.getByText('Thinking…')).toBeTruthy();
    expect(stopwatchText(container)).toBe('810ms');

    await rerender({ finalized: true });
    expect(screen.getByText('Thought for')).toBeTruthy();
    expect(stopwatchText(container)).toBe('810ms');
  });

  it('shows an open time-unknown snapshot without claiming a duration', async () => {
    const { container, rerender } = render(ThinkingBlock, {
      props: { text: 'Provider is reasoning', agentName: 'Kory', timeUnknown: true, active: true },
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(screen.getByText('Thinking…')).toBeTruthy();
    expect(stopwatchText(container)).toBeUndefined();

    await rerender({ finalized: true, active: false });
    expect(stopwatchText(container)).toBe('· time unknown');
  });

  it('keeps a restored duration stable and supports a timing-only finish', async () => {
    const { container } = render(ThinkingBlock, {
      props: {
        text: '',
        agentName: 'Kory',
        durationMs: 42_500,
        finalized: true,
        thinkingStartedAt: Date.now() - 7_200_000,
      },
    });
    expect(screen.getByText('Thought for')).toBeTruthy();
    expect(stopwatchText(container)).toBe('42.5s');
    await vi.advanceTimersByTimeAsync(600_000);
    expect(stopwatchText(container)).toBe('42.5s');
    expect(screen.queryByText('Thinking…')).toBeNull();
  });

  it('labels a provider summary without treating its delivery time as reasoning time', () => {
    const { container } = render(ThinkingBlock, {
      props: {
        text: 'Checked relevant files.',
        agentName: 'Kory',
        reasoningKind: 'summary',
        timeUnknown: true,
        finalized: true,
      },
    });
    expect(screen.getByText('Reasoning summary')).toBeTruthy();
    expect(stopwatchText(container)).toBe('· time unknown');
  });

  it('does not show a future minute while formatting elapsed time near rollover', () => {
    const { container } = render(ThinkingBlock, {
      props: { text: 'Checking', agentName: 'Kory', durationMs: 119_999 },
    });
    expect(stopwatchText(container)).toBe('1m 59s');
  });
});
