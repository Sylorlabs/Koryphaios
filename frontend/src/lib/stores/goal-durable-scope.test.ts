import { expect, it, vi } from 'vitest';
import type { Goal } from '@koryphaios/shared';
import { goalStore } from './goals.svelte';
const mocks = vi.hoisted(() => ({ apiFetch: vi.fn(), sessionStore: { activeSessionId: 'a' } }));
vi.mock('$lib/api.svelte', () => ({ apiFetch: mocks.apiFetch }));
vi.mock('./sessions.svelte', () => ({ sessionStore: mocks.sessionStore }));
vi.mock('./session-removal', () => ({ onSessionRemoved: vi.fn(), onSessionsRemoved: vi.fn() }));
const row = (id: string, scope: Goal['scope'], extra: Partial<Goal> = {}): Goal => ({
  id,
  scope,
  objective: id,
  ownerUserId: 'local-user',
  status: 'queued',
  priority: 0,
  sortOrder: 0,
  checklist: [],
  activity: [],
  linkedSessionIds: [],
  activeDurationMs: 0,
  createdAt: 0,
  updatedAt: 0,
  ...extra,
});
const response = (rows: Goal[]) => ({ json: async () => ({ ok: true, data: rows }) });
it('scoped GET and late requests never expose a previous chat or legacy ownerless shared goal', async () => {
  const privateA = row('A', 'session', { sessionId: 'a' }),
    shared = row('W', 'workspace', { workspacePath: '/work' });
  const legacy = row('old', 'workspace', { ownerUserId: undefined, workspacePath: undefined });
  mocks.apiFetch.mockResolvedValueOnce(response([privateA, shared, legacy]));
  await goalStore.refresh('a');
  expect(goalStore.goals.map((x) => x.id)).toEqual(['A', 'W']);
  expect(mocks.apiFetch.mock.calls.at(-1)?.[1]?.headers['X-Koryphaios-Session']).toBe('a');
  let resolve!: (value: unknown) => void;
  mocks.apiFetch.mockReturnValueOnce(new Promise((r) => (resolve = r)));
  const pending = goalStore.refresh('a');
  mocks.sessionStore.activeSessionId = 'b';
  expect(goalStore.goals).toEqual([]);
  mocks.apiFetch.mockResolvedValueOnce(response([row('B', 'session', { sessionId: 'b' })]));
  await goalStore.refresh('b');
  resolve(response([privateA, shared]));
  await pending;
  expect(goalStore.goals.map((x) => x.id)).toEqual(['B']);
  goalStore.handleUpdated({ goal: privateA });
  goalStore.handleUpdated({ goal: shared });
  expect(goalStore.goals.map((x) => x.id)).toEqual(['B']);
});
it('side goal creation pins origin and does not overwrite main selection or visible goals', async () => {
  mocks.sessionStore.activeSessionId = 'b';
  goalStore.selectedGoalId = 'B';
  const side = row('SIDE', 'session', { sessionId: 'side' });
  mocks.apiFetch.mockResolvedValueOnce({ json: async () => ({ ok: true, data: side }) });
  await goalStore.create({
    objective: 'side',
    scope: 'session',
    sessionId: 'side',
    originSessionId: 'side',
  });
  expect(mocks.apiFetch.mock.calls.at(-1)?.[1]?.headers['X-Koryphaios-Session']).toBe('side');
  expect(goalStore.selectedGoalId).toBe('B');
  expect(goalStore.goals.map((x) => x.id)).toEqual(['B']);
});
