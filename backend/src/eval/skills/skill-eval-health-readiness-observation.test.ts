import { expect, test } from 'bun:test';
import { createHealthReadinessObservationScope } from './skill-eval-health-readiness-observation';

test('a UI observation shares only the exact probe identity and preserves its raw blockers', () => {
  let now = 0;
  let firstCalls = 0;
  let otherCalls = 0;
  const raw = ['Tool A unavailable', 'Tool A unavailable', 'Tool B unavailable'];
  const first = () => {
    firstCalls++;
    return raw;
  };
  const other = () => {
    otherCalls++;
    return ['Distinct required tool unavailable'];
  };
  const scope = createHealthReadinessObservationScope(() => now);
  const initial = scope.observe(first);
  expect(initial).toEqual(raw);
  expect(Object.isFrozen(initial)).toBe(true);
  raw.splice(0);
  expect(scope.observe(first)).toEqual([
    'Tool A unavailable',
    'Tool A unavailable',
    'Tool B unavailable',
  ]);
  expect(scope.observe(other)).toEqual(['Distinct required tool unavailable']);
  expect(firstCalls).toBe(1);
  expect(otherCalls).toBe(1);
  expect(scope.uses).toBe(3);

  // A separate health build observes the actual new state, never the former
  // request's cached blocker array.
  const later = createHealthReadinessObservationScope(() => now);
  expect(later.observe(first)).toEqual([]);
  expect(firstCalls).toBe(2);

  now = 29_999;
  expect(scope.observe(first)).toEqual(initial);
  expect(firstCalls).toBe(2);
  now = 30_000;
  expect(scope.observe(first)).toEqual([]);
  expect(firstCalls).toBe(3);
  // A backwards wall clock does not resurrect an earlier observation.
  now = 29_999;
  expect(scope.observe(first)).toEqual([]);
  expect(firstCalls).toBe(4);
});

test('a transient probe error is never cached or converted into an empty readiness result', () => {
  let now = 0;
  let calls = 0;
  const unstable = () => {
    calls++;
    if (calls === 2 || calls === 3) throw new Error('Probe interrupted');
    return calls === 1 ? [] : ['Actual blocker after interruption'];
  };
  const scope = createHealthReadinessObservationScope(() => now);
  expect(scope.observe(unstable)).toEqual([]);
  now = 30_000;
  expect(() => scope.observe(unstable)).toThrow('Probe interrupted');
  // Even if the clock moves back within the previous ready observation's age,
  // that expired result must not be resurrected after the failed probe.
  now = 29_999;
  expect(() => scope.observe(unstable)).toThrow('Probe interrupted');
  expect(scope.observe(unstable)).toEqual(['Actual blocker after interruption']);
  expect(calls).toBe(4);
  expect(scope.uses).toBe(4);

  const invalid = (() => undefined) as unknown as () => readonly string[];
  expect(() => scope.observe(invalid)).toThrow('Invalid health readiness observation');
  expect(() => scope.observe(invalid)).toThrow('Invalid health readiness observation');
  expect(scope.uses).toBe(6);
});
