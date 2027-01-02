import { cleanup, fireEvent, render, screen } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  clock: { now: 0 },
}));

vi.mock('$lib/api.svelte', async () => {
  const actual = await vi.importActual<typeof import('$lib/api.svelte')>('$lib/api.svelte');
  return { apiFetch: mocks.apiFetch, parseJsonResponse: actual.parseJsonResponse };
});
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('$lib/stores/toast.svelte', () => ({ toastStore: { error: vi.fn(), success: vi.fn() } }));
vi.mock('$lib/utils/now-signal.svelte', () => ({
  useSecondClock: () => ({
    get now() {
      return mocks.clock.now;
    },
    unsubscribe: vi.fn(),
  }),
}));

import PendingResumeBanner from './PendingResumeBanner.svelte';
import { pendingResumeStore } from '$lib/stores/pending-resume.svelte';

const resumeAt = new Date(2026, 10, 24, 15, 40).getTime();

function record(overrides: Record<string, unknown> = {}) {
  return {
    pendingResume: {
      id: 'pr-1',
      reason: 'usage_limit',
      provider: 'anthropic',
      model: 'claude',
      resumeAt,
      attempt: 0,
      maxAttempts: 3,
      state: 'scheduled',
      message: 'Usage limit reached until 3:40 PM',
      ...overrides,
    },
  };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

beforeEach(() => {
  vi.clearAllMocks();
  pendingResumeStore.reset();
  mocks.clock.now = resumeAt - 125_000;
  // The banner reads the durable record on open; nothing is pending by default.
  mocks.apiFetch.mockResolvedValue(json({ ok: true, pendingResume: null }));
});

afterEach(() => cleanup());

describe('PendingResumeBanner', () => {
  it('shows nothing when the chat is not paused', () => {
    render(PendingResumeBanner, { props: { sessionId: 'a' } });
    expect(screen.queryByTestId('pending-resume-banner')).toBeNull();
    expect(mocks.apiFetch).toHaveBeenCalledWith('/api/sessions/a/pending-resume');
  });

  it('describes the pause with time, countdown and attempt, and announces it once', async () => {
    mocks.apiFetch.mockResolvedValueOnce(json({ ok: true, pendingResume: record().pendingResume }));
    render(PendingResumeBanner, { props: { sessionId: 'a' } });

    const banner = await screen.findByTestId('pending-resume-banner');
    const time = new Date(resumeAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    expect(banner.textContent).toContain('Paused:');
    expect(banner.textContent).toContain(`Anthropic usage limit · resumes at ${time}`);
    expect(banner.textContent).toContain('(in 2m 05s)');
    expect(banner.textContent).toContain('attempt 1 of 3');
    expect(screen.getByRole('status').textContent).toBe(
      `Paused: Anthropic usage limit. Resumes at ${time}, attempt 1 of 3.`,
    );
    expect(screen.getByRole('button', { name: 'Resume now' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Cancel the automatic resume' })).toBeEnabled();
  });

  it('shows only its own chat’s pause', async () => {
    render(PendingResumeBanner, { props: { sessionId: 'a' } });
    pendingResumeStore.applyEvent('b', record());
    await Promise.resolve();
    expect(screen.queryByTestId('pending-resume-banner')).toBeNull();
  });

  it('Resume now posts and switches to the resuming state', async () => {
    render(PendingResumeBanner, { props: { sessionId: 'a' } });
    await Promise.resolve();
    pendingResumeStore.applyEvent('a', record({ attempt: 1 }));
    mocks.apiFetch.mockResolvedValueOnce(json({ ok: true, status: 'resumed' }));

    await fireEvent.click(await screen.findByRole('button', { name: 'Resume now' }));
    expect(mocks.apiFetch).toHaveBeenCalledWith('/api/sessions/a/resume-now', { method: 'POST' });
    await vi.waitFor(() =>
      expect(screen.getByTestId('pending-resume-banner').textContent).toContain('Resuming after'),
    );
    expect(screen.getByRole('button', { name: 'Resume now' })).toBeDisabled();
  });

  it('Cancel deletes the pending resume and hides the banner', async () => {
    render(PendingResumeBanner, { props: { sessionId: 'a' } });
    await Promise.resolve();
    pendingResumeStore.applyEvent('a', record());
    mocks.apiFetch.mockResolvedValueOnce(json({ ok: true }));

    await fireEvent.click(
      await screen.findByRole('button', { name: 'Cancel the automatic resume' }),
    );
    expect(mocks.apiFetch).toHaveBeenCalledWith('/api/sessions/a/pending-resume', {
      method: 'DELETE',
    });
    await vi.waitFor(() => expect(screen.queryByTestId('pending-resume-banner')).toBeNull());
  });
});
