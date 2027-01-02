import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn(), error: vi.fn(), success: vi.fn() }));

vi.mock('$lib/api.svelte', async () => {
  const actual = await vi.importActual<typeof import('$lib/api.svelte')>('$lib/api.svelte');
  return { apiFetch: mocks.apiFetch, parseJsonResponse: actual.parseJsonResponse };
});
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('./toast.svelte', () => ({ toastStore: { error: mocks.error, success: mocks.success } }));

import { scheduleStore } from './schedules.svelte';
import { notifySessionRemoved } from './session-removal';

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function row(id: string, sessionId: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    sessionId,
    target: 'same_chat',
    schedule: { kind: 'interval', intervalMs: 600_000 },
    prompt: `Check ${id}`,
    status: 'active',
    nextRunAt: 10_000,
    lastRunAt: null,
    lastChatId: null,
    runCount: 0,
    createdAt: 1_000,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  scheduleStore.reset();
});

describe('schedule store', () => {
  it('loads one chat’s schedules by sessionId, sorted by next run', async () => {
    mocks.apiFetch.mockResolvedValueOnce(
      response({
        ok: true,
        data: [row('late', 'a', { nextRunAt: 50_000 }), row('soon', 'a'), row('other', 'b')],
      }),
    );
    await scheduleStore.loadForSession('a');
    expect(mocks.apiFetch).toHaveBeenCalledWith('/api/schedules?sessionId=a');
    // A row for another chat never lands in this chat's list.
    expect(scheduleStore.forSession('a').rows.map((r) => r.id)).toEqual(['soon', 'late']);
    expect(scheduleStore.forSession('b').loaded).toBe(false);
  });

  it('asks for inactive rows when requested and keeps errors per chat', async () => {
    mocks.apiFetch.mockResolvedValueOnce(response({ ok: false, error: 'boom' }, 500));
    await scheduleStore.loadForSession('a', { includeInactive: true });
    expect(mocks.apiFetch).toHaveBeenCalledWith('/api/schedules?sessionId=a&includeInactive=1');
    expect(scheduleStore.forSession('a').error).toBe('boom');
    expect(scheduleStore.forSession('b').error).toBeNull();
  });

  it('cancels a schedule and applies the returned row to both projections', async () => {
    mocks.apiFetch
      .mockResolvedValueOnce(response({ ok: true, data: [row('s1', 'a')] }))
      .mockResolvedValueOnce(response({ ok: true, data: [row('s1', 'a')] }))
      .mockResolvedValueOnce(response({ ok: true, data: row('s1', 'a', { status: 'cancelled' }) }));
    await scheduleStore.loadForSession('a');
    await scheduleStore.loadAll();

    await expect(scheduleStore.cancel('a', 's1')).resolves.toBe(true);
    expect(mocks.apiFetch).toHaveBeenLastCalledWith('/api/schedules/s1', { method: 'DELETE' });
    expect(scheduleStore.forSession('a').rows[0]?.status).toBe('cancelled');
    expect(scheduleStore.all.rows[0]?.status).toBe('cancelled');
  });

  it('reports a failed cancel', async () => {
    mocks.apiFetch.mockResolvedValueOnce(response({ ok: false }, 404));
    await expect(scheduleStore.cancel('a', 'missing')).resolves.toBe(false);
    expect(mocks.error).toHaveBeenCalled();
  });

  it('forgets a deleted chat’s list', async () => {
    mocks.apiFetch.mockResolvedValueOnce(response({ ok: true, data: [row('s1', 'a')] }));
    await scheduleStore.loadForSession('a');
    notifySessionRemoved('a');
    expect(scheduleStore.forSession('a').rows).toEqual([]);
  });
});
