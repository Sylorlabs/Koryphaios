import { describe, expect, test } from 'bun:test';
import {
  alwaysPinnedSkills,
  atSafeHopBoundary,
  MAX_FINAL_ANSWER_CONTINUATIONS,
  MAX_OUTPUT_LIMIT_CONTINUATIONS,
  NEXT_STEP_GUIDANCE,
  turnProducedNoOutput,
  UnsupportedFreshRegenerationError,
} from './manager-turn-outcomes';

describe('turnProducedNoOutput', () => {
  test('empty turn is no output', () => {
    expect(turnProducedNoOutput({})).toBe(true);
    expect(turnProducedNoOutput({ content: '', reasoningContent: '' })).toBe(true);
  });

  test('any user-visible signal is output', () => {
    expect(turnProducedNoOutput({ content: 'hi' })).toBe(false);
    expect(turnProducedNoOutput({ reasoningContent: 'thinking' })).toBe(false);
    expect(turnProducedNoOutput({ completedToolCalls: [{}] })).toBe(false);
    expect(turnProducedNoOutput({ observedNativeTool: true })).toBe(false);
  });
});

describe('atSafeHopBoundary', () => {
  test('no tools and no native work is safe', () => {
    expect(atSafeHopBoundary({})).toBe(true);
    expect(atSafeHopBoundary({ completedToolCalls: [] })).toBe(true);
  });

  test('pending or native tool work is unsafe', () => {
    expect(atSafeHopBoundary({ completedToolCalls: [{}] })).toBe(false);
    expect(atSafeHopBoundary({ observedNativeTool: true })).toBe(false);
  });
});

describe('alwaysPinnedSkills', () => {
  test('plan mode always adds the plan contract', () => {
    expect(alwaysPinnedSkills('plan')).toContain('plan-mode');
    expect(alwaysPinnedSkills('act')).not.toContain('plan-mode');
    expect(alwaysPinnedSkills(undefined)).not.toContain('plan-mode');
  });
});

describe('continuation bounds and guidance', () => {
  test('bounds stay small and positive', () => {
    expect(MAX_FINAL_ANSWER_CONTINUATIONS).toBeGreaterThan(0);
    expect(MAX_FINAL_ANSWER_CONTINUATIONS).toBeLessThanOrEqual(5);
    expect(MAX_OUTPUT_LIMIT_CONTINUATIONS).toBeGreaterThan(0);
    expect(MAX_OUTPUT_LIMIT_CONTINUATIONS).toBeLessThanOrEqual(5);
  });

  test('next-step guidance names the tool and the ask_user escape hatch', () => {
    expect(NEXT_STEP_GUIDANCE).toContain('suggest_next_step');
    expect(NEXT_STEP_GUIDANCE).toContain('ask_user');
  });
});

describe('UnsupportedFreshRegenerationError', () => {
  test('carries the provider name and a stable error name', () => {
    const err = new UnsupportedFreshRegenerationError('codex');
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('UnsupportedFreshRegenerationError');
    expect(err.providerName).toBe('codex');
    expect(err.message).toContain('codex');
  });
});
