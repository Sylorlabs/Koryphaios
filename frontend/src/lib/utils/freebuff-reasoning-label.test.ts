import { describe, expect, it } from 'vitest';
import {
  exactFreebuffEffortLadder,
  freebuffEffortDisplay,
  pendingFreebuffEffortDisplay,
} from './freebuff-reasoning-label';

const deepseek = ['minimal', 'low', 'high', 'max'];
const ordinary = ['low', 'medium', 'high', 'xhigh'];
const modelA = 'freebuff-account:account-a:freebuff/catalog-demo';
const modelB = 'freebuff-account:account-b:freebuff/catalog-demo';
const rows = [
  { provider: 'freebuff', model: modelA, accountId: 'a', reasoningLevels: deepseek },
  { provider: 'freebuff', model: modelB, accountId: 'b', reasoningLevels: ordinary },
];

describe('reported Freebuff effort display', () => {
  it('uses the full reported ladder for the exact account-scoped model', () => {
    const first = exactFreebuffEffortLadder('freebuff', modelA, rows);
    const second = exactFreebuffEffortLadder('freebuff', modelB, rows);
    expect(freebuffEffortDisplay('low', first).label).toBe('Balanced');
    expect(freebuffEffortDisplay('minimal', first).label).toBe('Instant');
    expect(freebuffEffortDisplay('low', second).label).toBe('Low');
    expect(freebuffEffortDisplay('medium', second).label).toBe('Balanced');
    expect(freebuffEffortDisplay('xhigh', second).label).toBe('Extra high');
    expect(freebuffEffortDisplay('low', ['low', 'high', 'max']).label).toBe('Low');
    expect(deepseek).toEqual(['minimal', 'low', 'high', 'max']);
    expect(ordinary).toEqual(['low', 'medium', 'high', 'xhigh']);
  });

  it('never guesses from an alias, ambiguous account, stale rung or missing evidence', () => {
    expect(exactFreebuffEffortLadder('freebuff', 'freebuff/catalog-demo', rows)).toBeUndefined();
    expect(exactFreebuffEffortLadder('codex', modelA, rows)).toBeUndefined();
    expect(exactFreebuffEffortLadder('freebuff', modelA, [
      ...rows, { ...rows[0], accountId: 'other' },
    ])).toBeUndefined();
    expect(exactFreebuffEffortLadder('freebuff', modelA, [
      { ...rows[0], accountId: undefined },
    ])).toBeUndefined();
    expect(exactFreebuffEffortLadder('freebuff', modelA, [
      { ...rows[0], reasoningLevels: [] },
    ])).toBeUndefined();
    expect(freebuffEffortDisplay('low').label).toBe('low');
    expect(freebuffEffortDisplay('medium', deepseek)).toMatchObject({
      label: 'medium', description: 'Wire effort; not in the reported model ladder',
    });
    expect(freebuffEffortDisplay('future-rung', ['future-rung']).label).toBe('future-rung');
  });

  it('requires an exact account-qualified pending prompt reference', () => {
    const team = [
      { id: `freebuff:${modelA}`, providerKey: 'freebuff', freebuffReasoningLevels: deepseek },
      { id: `freebuff:${modelB}`, providerKey: 'freebuff', freebuffReasoningLevels: ordinary },
      { id: 'freebuff:freebuff/catalog-demo', providerKey: 'freebuff', freebuffReasoningLevels: deepseek },
    ];
    expect(pendingFreebuffEffortDisplay(`freebuff:${modelA}`, 'low', team)?.label).toBe('Balanced');
    expect(pendingFreebuffEffortDisplay(`freebuff:${modelB}`, 'low', team)?.label).toBe('Low');
    expect(pendingFreebuffEffortDisplay('freebuff:freebuff/catalog-demo', 'low', team)?.label).toBe('low');
    expect(pendingFreebuffEffortDisplay(`freebuff:${modelA}`, 'low', [...team, team[0]])?.label).toBe('low');
    expect(pendingFreebuffEffortDisplay(modelA, 'low', team)).toBeUndefined();
    expect(pendingFreebuffEffortDisplay('codex:other', 'medium', team)).toBeUndefined();
  });
});
