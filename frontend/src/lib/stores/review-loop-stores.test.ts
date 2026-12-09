import { describe, expect, it, vi } from 'vitest';
import type { PullRequestStatusSnapshot, ReviewComment, WSMessage } from '@koryphaios/shared';
import { createReviewCommentStore } from './review-comments.svelte';
import { checkBucket, createPullRequestStore } from './pull-request-status.svelte';

function comment(id: string, extra: Partial<ReviewComment> = {}): ReviewComment {
  return {
    id,
    sessionId: 's1',
    filePath: 'src/a.ts',
    line: 3,
    side: 'new',
    staged: false,
    body: `body ${id}`,
    status: 'open',
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

describe('review comment store', () => {
  it('adds, resolves and deletes comments through the chat-scoped routes', async () => {
    const request = vi.fn(async (sessionId: string, path: string, init?: RequestInit) => {
      if (init?.method === 'POST' && path.endsWith('/review-comments')) {
        const body = JSON.parse(String(init.body));
        return { ok: true, data: { comment: comment('c1', { ...body, sessionId }) } };
      }
      if (path.endsWith('/resolve'))
        return { ok: true, data: { comment: comment('c1', { status: 'resolved' }) } };
      if (init?.method === 'DELETE') return { ok: true };
      return { ok: true, data: { comments: [] } };
    });
    const store = createReviewCommentStore({ request: request as never });

    await store.add('s1', {
      filePath: 'src/a.ts',
      line: 3,
      side: 'old',
      body: 'why?',
      hunkHeader: '@@ -1,3 +1,4 @@',
      staged: false,
    });
    expect(request).toHaveBeenCalledWith(
      's1',
      '/api/sessions/s1/review-comments',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(store.open('s1')).toHaveLength(1);
    expect(store.forFile('s1', 'src/a.ts', false)[0]).toMatchObject({ side: 'old', body: 'why?' });
    expect(store.forFile('s1', 'src/a.ts', true)).toHaveLength(0);

    await store.resolve('s1', 'c1');
    expect(request).toHaveBeenLastCalledWith('s1', '/api/sessions/s1/review-comments/c1/resolve', {
      method: 'POST',
    });
    expect(store.open('s1')).toHaveLength(0);

    await store.remove('s1', 'c1');
    expect(store.comments('s1')).toHaveLength(0);
  });

  it('sends once at a time, marks the batch, and surfaces a refused send', async () => {
    const pending = deferred<unknown>();
    const request = vi.fn(async (_sessionId: string, path: string) => {
      if (path.endsWith('/send')) return pending.promise;
      return { ok: true, data: { comments: [comment('c1'), comment('c2')] } };
    });
    const store = createReviewCommentStore({ request: request as never });
    await store.load('s1');

    const first = store.send('s1');
    expect(store.isSending('s1')).toBe(true);
    expect(await store.send('s1')).toBeNull(); // the button is disabled; a second call is a no-op
    pending.resolve({
      ok: true,
      data: { batchId: 'b1', commentIds: ['c1', 'c2'], accepted: 'queued' },
    });
    expect(await first).toMatchObject({ accepted: 'queued' });
    expect(store.isSending('s1')).toBe(false);
    expect(store.comments('s1').every((c) => c.sentBatchId === 'b1')).toBe(true);
    expect(request.mock.calls.filter(([, path]) => String(path).endsWith('/send'))).toHaveLength(1);

    request.mockImplementationOnce(async () => {
      throw new Error('The chat could not accept the review comments now.');
    });
    expect(await store.send('s1')).toBeNull();
    expect(store.error('s1')).toMatch(/could not accept/);
  });

  it('replaces a chat list from session.review_comments without touching another chat', async () => {
    const stale = deferred<unknown>();
    const request = vi.fn(() => stale.promise);
    const store = createReviewCommentStore({ request: request as never });
    const load = store.load('s1');
    store.handleUpdate({
      type: 'session.review_comments',
      sessionId: 's1',
      payload: { sessionId: 's1', comments: [comment('pushed')] },
    } as WSMessage);
    stale.resolve({ ok: true, data: { comments: [comment('stale')] } });
    await load;
    expect(store.comments('s1').map((c) => c.id)).toEqual(['pushed']);
    expect(store.comments('s2')).toEqual([]);

    store.handleUpdate({
      type: 'session.review_comments',
      payload: { comments: [] },
    } as unknown as WSMessage);
    store.handleUpdate({
      type: 'session.review_comments',
      sessionId: 's2',
      payload: { sessionId: 's1', comments: [comment('x')] },
    } as WSMessage);
    expect(store.comments('s1').map((c) => c.id)).toEqual(['pushed']);
    expect(store.comments('s2')).toEqual([]);
  });
});

function snapshot(extra: Partial<PullRequestStatusSnapshot> = {}): PullRequestStatusSnapshot {
  return {
    number: 7,
    repository: 'o/r',
    url: 'https://github.com/o/r/pull/7',
    title: 'Fix it',
    state: 'open',
    draft: false,
    reviewDecision: 'changes_requested',
    mergeable: 'mergeable',
    checks: [],
    failingCheckCount: 2,
    pendingCheckCount: 0,
    reviews: [{ id: 'r1', author: 'a', state: 'changes_requested', body: 'nope' }],
    comments: [],
    observedAt: 1,
    signature: 'sig',
    ...extra,
  };
}

describe('pull request store', () => {
  it('reads with refresh, counts actionable items and applies pushed snapshots', async () => {
    const request = vi.fn(async () => ({
      ok: true,
      data: { linked: true, status: snapshot(), lastError: 'rate limited' },
    }));
    const store = createPullRequestStore({ request: request as never });
    await store.load('s1', { refresh: true });
    expect(request).toHaveBeenCalledWith('s1', '/api/sessions/s1/pull-request/status?refresh=true');
    expect(store.view('s1')?.lastError).toBe('rate limited');
    expect(store.actionableCount('s1')).toBe(3);

    store.handleUpdate({
      type: 'session.pull_request_status',
      sessionId: 's1',
      payload: { sessionId: 's1', status: snapshot({ failingCheckCount: 0, reviews: [] }) },
    } as WSMessage);
    expect(store.view('s1')).toEqual({
      linked: true,
      status: expect.objectContaining({ failingCheckCount: 0 }),
    });
    expect(store.actionableCount('s1')).toBe(0);
    expect(store.view('s2')).toBeNull();
  });

  it('keeps one send in flight and records a failure', async () => {
    const pending = deferred<unknown>();
    const store = createPullRequestStore({ request: vi.fn(() => pending.promise) as never });
    const first = store.sendFailures('s1');
    expect(store.isSending('s1')).toBe(true);
    expect(await store.sendFailures('s1')).toBeNull();
    pending.resolve({
      ok: true,
      data: { batchId: 'b', failingChecks: 2, reviewItems: 1, accepted: true },
    });
    expect(await first).toMatchObject({ failingChecks: 2 });
    expect(store.isSending('s1')).toBe(false);
  });

  it('buckets check states', () => {
    expect(checkBucket('success')).toBe('pass');
    expect(checkBucket('pending')).toBe('pending');
    expect(checkBucket('skipped')).toBe('skipped');
    for (const state of ['failure', 'timed_out', 'cancelled', 'action_required', 'error']) {
      expect(checkBucket(state)).toBe('fail');
    }
  });
});
