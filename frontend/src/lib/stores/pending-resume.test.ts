import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn(), error: vi.fn() }));

vi.mock('$lib/api.svelte', async () => {
  const actual = await vi.importActual<typeof import('$lib/api.svelte')>('$lib/api.svelte');
  return { apiFetch: mocks.apiFetch, parseJsonResponse: actual.parseJsonResponse };
});
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('./toast.svelte', () => ({ toastStore: { error: mocks.error, success: vi.fn() } }));

import {
  formatResumeCountdown,
  normalizePendingResume,
  pendingResumeStore,
} from './pending-resume.svelte';
import { notifySessionRemoved } from './session-removal';

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

const wire = {
  id: 'pr-1',
  reason: 'usage_limit',
  provider: 'anthropic',
  model: 'claude-x',
  resumeAt: 1_800_000,
  attempt: 0,
  maxAttempts: 3,
  state: 'scheduled',
  message: 'Usage limit reached',
};

beforeEach(() => {
  vi.clearAllMocks();
  pendingResumeStore.reset();
});

describe('pending resume store', () => {
  it('keys every record by the event sessionId and clears only that chat', () => {
    pendingResumeStore.applyEvent('a', { pendingResume: wire });
    pendingResumeStore.applyEvent('b', { pendingResume: { ...wire, id: 'pr-2', attempt: 1 } });

    expect(pendingResumeStore.get('a')?.id).toBe('pr-1');
    expect(pendingResumeStore.get('b')?.attempt).toBe(1);

    pendingResumeStore.applyEvent('a', { pendingResume: null, clearedReason: 'resumed' });
    expect(pendingResumeStore.get('a')).toBeNull();
    expect(pendingResumeStore.get('b')?.id).toBe('pr-2');
  });

  it('ignores an event without a sessionId', () => {
    pendingResumeStore.applyEvent('', { pendingResume: wire });
    expect(pendingResumeStore.get('')).toBeNull();
  });

  it('loads the durable record and keeps a known maxAttempts the GET omits', async () => {
    pendingResumeStore.applyEvent('a', { pendingResume: wire });
    const { maxAttempts: _omitted, ...stored } = wire;
    mocks.apiFetch.mockResolvedValueOnce(
      response({ ok: true, pendingResume: { ...stored, sessionId: 'a', attempt: 1 } }),
    );
    await pendingResumeStore.load('a');
    expect(mocks.apiFetch).toHaveBeenCalledWith('/api/sessions/a/pending-resume');
    expect(pendingResumeStore.get('a')).toMatchObject({ attempt: 1, maxAttempts: 3 });
  });

  it('does not let a slow GET overwrite a newer realtime event', async () => {
    let resolve!: (value: Response) => void;
    mocks.apiFetch.mockReturnValueOnce(new Promise<Response>((r) => (resolve = r)));
    const loading = pendingResumeStore.load('a');
    pendingResumeStore.applyEvent('a', { pendingResume: null, clearedReason: 'cancelled' });
    resolve(response({ ok: true, pendingResume: wire }));
    await loading;
    expect(pendingResumeStore.get('a')).toBeNull();
  });

  it('resumes now and marks the record resuming', async () => {
    pendingResumeStore.applyEvent('a', { pendingResume: wire });
    mocks.apiFetch.mockResolvedValueOnce(response({ ok: true, status: 'resumed' }));
    await expect(pendingResumeStore.resumeNow('a')).resolves.toBe(true);
    expect(mocks.apiFetch).toHaveBeenCalledWith('/api/sessions/a/resume-now', { method: 'POST' });
    expect(pendingResumeStore.get('a')?.state).toBe('resuming');
  });

  it('surfaces a conflicting resume and clears a vanished one', async () => {
    pendingResumeStore.applyEvent('a', { pendingResume: wire });
    mocks.apiFetch.mockResolvedValueOnce(
      response({ ok: false, error: 'The automatic resume is already running.' }, 409),
    );
    await pendingResumeStore.resumeNow('a');
    expect(mocks.error).toHaveBeenCalledWith('The automatic resume is already running.');

    mocks.apiFetch.mockResolvedValueOnce(response({ ok: false }, 404));
    await pendingResumeStore.resumeNow('a');
    expect(pendingResumeStore.get('a')).toBeNull();
  });

  it('cancels through DELETE and forgets the record', async () => {
    pendingResumeStore.applyEvent('a', { pendingResume: wire });
    mocks.apiFetch.mockResolvedValueOnce(response({ ok: true }));
    await expect(pendingResumeStore.cancel('a')).resolves.toBe(true);
    expect(mocks.apiFetch).toHaveBeenCalledWith('/api/sessions/a/pending-resume', {
      method: 'DELETE',
    });
    expect(pendingResumeStore.get('a')).toBeNull();
  });

  it('drops a deleted chat’s record', () => {
    pendingResumeStore.applyEvent('gone', { pendingResume: wire });
    notifySessionRemoved('gone');
    expect(pendingResumeStore.get('gone')).toBeNull();
  });

  it('rejects malformed records', () => {
    expect(normalizePendingResume({ id: 'x' })).toBeNull();
    expect(normalizePendingResume(null)).toBeNull();
    expect(normalizePendingResume({ ...wire, maxAttempts: undefined })?.maxAttempts).toBeNull();
  });

  it('formats the countdown', () => {
    expect(formatResumeCountdown(0)).toBe('now');
    expect(formatResumeCountdown(9_200)).toBe('in 10s');
    expect(formatResumeCountdown(125_000)).toBe('in 2m 05s');
    expect(formatResumeCountdown(3_900_000)).toBe('in 1h 5m');
  });
});
