import type { Goal } from '@koryphaios/shared';
import { expect, it } from 'vitest';
import { goalInContext, pickSteeredGoal, pickGoalForAction } from './goal-actions';
const goal = (id: string, scope: Goal['scope'], extra: Partial<Goal> = {}): Goal => ({
  id,
  scope,
  objective: id,
  status: 'running',
  priority: 0,
  sortOrder: 0,
  checklist: [],
  linkedSessionIds: [],
  activity: [],
  activeDurationMs: 0,
  createdAt: 0,
  updatedAt: 0,
  ...extra,
});
it('does not surface a project goal in a global chat or different project', () => {
  const foreign = goal('other-project', 'project', { projectPath: '/a' });
  expect(goalInContext(foreign, undefined, 'b')).toBe(false);
  expect(goalInContext(foreign, '/b', 'b')).toBe(false);
  expect(pickSteeredGoal([foreign], 'other-project', 'b')).toBeUndefined();
  expect(
    pickGoalForAction([foreign], 'other-project', 'goal_pause', undefined, 'b'),
  ).toBeUndefined();
});
it('a session goal is private to its owning chat even if stale execution points elsewhere', () => {
  const foreign = goal('other-chat', 'session', {
    sessionId: 'a',
    execution: { sessionId: 'b' } as Goal['execution'],
  });
  expect(goalInContext(foreign, '/p', 'b')).toBe(false);
  expect(pickSteeredGoal([foreign], '', 'b', '/p')).toBeUndefined();
  expect(pickSteeredGoal([foreign], 'other-chat', 'a', '/p')?.id).toBe('other-chat');
});
