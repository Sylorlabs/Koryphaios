// @vitest-environment happy-dom
import { fireEvent, render, screen } from '@testing-library/svelte';
import { describe, expect, it } from 'vitest';
import {
  legacyTurnParts,
  reduceTurnEvents,
  turnEventFromWSMessage,
  type TurnEvent,
} from '@koryphaios/shared';
import ThinkingBlock from './ThinkingBlock.svelte';
import { partsToFeedEntries } from '$lib/stores/transcript-turns';

describe('ThinkingBlock with an unknown duration', () => {
  it('says "time unknown" instead of a stopwatch, keeping tokens and expand', async () => {
    const { container } = render(ThinkingBlock, {
      props: {
        text: 'Weighing the options.',
        agentName: 'Kory',
        thinkingStartedAt: 1_000,
        durationMs: 0,
        finalized: true,
        thinkingTokens: 1234,
        timeUnknown: true,
      },
    });

    const row = container.querySelector('.thinking-row') as HTMLElement;
    expect(row.textContent).toContain('Thought');
    expect(row.textContent).toContain('time unknown');
    expect(row.textContent).not.toContain('Thought for');
    expect(row.textContent).not.toMatch(/0\.0s|\d+(\.\d+)?s\b/);
    expect(container.querySelector('.thinking-tokens')?.textContent).toBe('1.2k tokens');

    await fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(screen.getByRole('region', { name: 'Reasoning' }).textContent).toContain(
      'Weighing the options.',
    );
  });

  it('never shimmers as live when the block is not finalized', () => {
    const { container } = render(ThinkingBlock, {
      props: { text: 'x', agentName: 'Kory', thinkingStartedAt: Date.now(), timeUnknown: true },
    });
    expect(container.querySelector('.shimmer')).toBeNull();
    expect(container.textContent).toContain('time unknown');
  });

  it('renders a legacy reasoning row (no stored duration) as time unknown, never 0.0s', () => {
    const [row] = partsToFeedEntries({
      sessionId: 's',
      messageId: 'm',
      parts: legacyTurnParts('answer', 'old reasoning', 5_000),
      agentName: 'Kory',
      glowClass: '',
    });
    expect(row).toMatchObject({ type: 'thinking', thinkingFinalized: true, durationUnknown: true });
    expect(row.durationMs).toBeUndefined();

    const { container } = render(ThinkingBlock, {
      props: {
        text: row.text,
        agentName: 'Kory',
        durationMs: row.durationMs,
        thinkingStartedAt: row.thinkingStartedAt,
        finalized: row.thinkingFinalized,
        timeUnknown: row.durationUnknown === true,
      },
    });
    expect(container.textContent).toContain('time unknown');
    expect(container.textContent).not.toContain('0.0s');
  });

  it('reload: a zero-span closed reasoning part (no stop event, persistence fallback) never shows 0.0s', () => {
    // Backend finalizeParts / frontend persistedTurnParts close a part whose
    // last token shares the start's millisecond. The reload expansion must
    // carry durationUnknown so the timer says "time unknown".
    const [row] = partsToFeedEntries({
      sessionId: 's',
      messageId: 'm',
      parts: [{ kind: 'reasoning', text: 'buffered once', startedAt: 5_000, endedAt: 5_000 }],
      agentName: 'Kory',
      glowClass: '',
    });
    expect(row.durationUnknown).toBe(true);
    expect(row.durationMs).toBeUndefined();
    const { container } = render(ThinkingBlock, {
      props: {
        text: row.text,
        agentName: 'Kory',
        durationMs: row.durationMs,
        thinkingStartedAt: row.thinkingStartedAt,
        finalized: row.thinkingFinalized,
        timeUnknown: row.durationUnknown === true,
      },
    });
    expect(container.textContent).toContain('time unknown');
    expect(container.textContent).not.toContain('0.0s');
  });

  it('shows a recorded step duration as step time, never as thinking time', () => {
    const stop = turnEventFromWSMessage({
      type: 'stream.thinking_stop',
      payload: { agentId: 'kory-manager', timeUnknown: true, stepMs: 11_227 },
      timestamp: 5_001,
    }) as TurnEvent;
    const [row] = partsToFeedEntries({
      sessionId: 's',
      messageId: 'm',
      parts: reduceTurnEvents([{ type: 'reasoning', text: 'Look.', timestamp: 5_000 }, stop]),
      agentName: 'Kory',
      glowClass: '',
    });
    const { container } = render(ThinkingBlock, {
      props: {
        text: row.text,
        agentName: 'Kory',
        finalized: row.thinkingFinalized,
        timeUnknown: row.durationUnknown === true,
        stepMs: row.metadata?.stepMs as number | undefined,
      },
    });
    expect(container.textContent).toContain('step 11.2s');
    expect(container.textContent).not.toContain('Thought for');
    expect(container.textContent).not.toContain('time unknown');
  });

  it('formats finalized sub-second durations in milliseconds instead of 0.0s', () => {
    const { container } = render(ThinkingBlock, {
      props: {
        text: 'Quick check.',
        agentName: 'Kory',
        thinkingStartedAt: 1_000,
        durationMs: 42,
        finalized: true,
      },
    });
    expect(container.textContent).toContain('Thought for');
    expect(container.textContent).toContain('42ms');
    expect(container.textContent).not.toContain('0.0s');
  });

  it('renders finalized 0ms duration as time unknown instead of 0.0s', () => {
    const { container } = render(ThinkingBlock, {
      props: {
        text: 'Buffered single event.',
        agentName: 'Kory',
        thinkingStartedAt: 1_000,
        durationMs: 0,
        finalized: true,
      },
    });
    expect(container.textContent).toContain('Thought');
    expect(container.textContent).toContain('time unknown');
    expect(container.textContent).not.toContain('0.0s');
    expect(container.textContent).not.toContain('0ms');
  });
});
