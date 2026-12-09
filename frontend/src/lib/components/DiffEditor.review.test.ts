import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitFileHunks, ReviewComment } from '@koryphaios/shared';

const backend = vi.hoisted(() => ({
  hunks: null as GitFileHunks | null,
  comments: [] as ReviewComment[],
  conflictOnce: false,
  calls: [] as { sessionId: string; path: string; method: string; body?: unknown }[],
}));

vi.mock('$lib/utils/api-json', () => {
  class ApiRequestError extends Error {
    constructor(
      message: string,
      readonly status: number,
    ) {
      super(message);
    }
  }
  return {
    ApiRequestError,
    requestSessionJson: vi.fn(async (sessionId: string, path: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
      backend.calls.push({ sessionId, path, method, body });
      if (path.includes('/git/hunks?')) return { ok: true, data: backend.hunks };
      if (/\/git\/hunks\/(stage|unstage|revert)$/.test(path)) {
        if (backend.conflictOnce) {
          backend.conflictOnce = false;
          throw new ApiRequestError('The file changed since this diff was shown.', 409);
        }
        return {
          ok: true,
          data: {
            action: 'stage',
            file: body.file,
            staged: false,
            hunkHeader: body.hunkHeader,
            revision: 'rev-2',
          },
        };
      }
      if (path.endsWith('/review-comments?status=all'))
        return { ok: true, data: { comments: backend.comments } };
      if (path.endsWith('/review-comments') && method === 'POST') {
        const comment = {
          id: `c${backend.comments.length + 1}`,
          sessionId,
          status: 'open',
          createdAt: 1,
          updatedAt: 1,
          staged: false,
          ...body,
        };
        backend.comments.push(comment);
        return { ok: true, data: { comment } };
      }
      if (path.endsWith('/review-comments/send')) {
        return {
          ok: true,
          data: { batchId: 'b1', commentIds: backend.comments.map((c) => c.id), accepted: true },
        };
      }
      throw new Error(`unexpected ${method} ${path}`);
    }),
  };
});

vi.mock('$lib/stores/git.svelte', () => ({
  gitStore: {
    state: {
      activeDiff: { file: 'src/a.ts', staged: false },
      currentDiff: '',
      currentFileContent: null,
    },
    closeDiff: vi.fn(),
    refreshStatus: vi.fn(async () => {}),
  },
}));
vi.mock('$lib/stores/sessions.svelte', () => ({ sessionStore: { activeSessionId: 's1' } }));
vi.mock('$lib/stores/toast.svelte', () => ({
  toastStore: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

import DiffEditor from './DiffEditor.svelte';

function fixtureHunks(revision = 'rev-1'): GitFileHunks {
  return {
    file: 'src/a.ts',
    staged: false,
    revision,
    hunks: [
      {
        index: 0,
        header: '@@ -10,3 +10,3 @@ fn',
        oldStart: 10,
        oldLines: 3,
        newStart: 10,
        newLines: 3,
        additions: 1,
        deletions: 1,
        lines: [' keep', '-old line', '+new line', ' tail'],
      },
    ],
  };
}

beforeEach(() => {
  backend.hunks = fixtureHunks();
  backend.comments = [];
  backend.conflictOnce = false;
  backend.calls = [];
});

describe('DiffEditor review loop', () => {
  it('renders hunks with old and new line numbers and comments on the old side', async () => {
    render(DiffEditor);
    const hunk = await screen.findByTestId('diff-hunk');
    expect(within(hunk).getByText('old line')).toBeTruthy();
    expect(within(hunk).getByRole('button', { name: 'Comment on old line 11' })).toBeTruthy();
    expect(within(hunk).getByRole('button', { name: 'Comment on new line 11' })).toBeTruthy();

    await fireEvent.click(within(hunk).getByRole('button', { name: 'Comment on old line 11' }));
    const box = screen.getByRole('textbox', { name: 'Review comment' });
    await fireEvent.input(box, { target: { value: 'Why was this removed?' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Add comment' }));

    await waitFor(() => expect(screen.getAllByTestId('review-comment')).toHaveLength(1));
    const post = backend.calls.find(
      (c) => c.method === 'POST' && c.path.endsWith('/review-comments'),
    );
    expect(post).toMatchObject({
      sessionId: 's1',
      path: '/api/sessions/s1/review-comments',
      body: {
        filePath: 'src/a.ts',
        line: 11,
        side: 'old',
        body: 'Why was this removed?',
        hunkHeader: '@@ -10,3 +10,3 @@ fn',
        staged: false,
      },
    });
  });

  it('sends open comments to the agent and counts them in the button', async () => {
    backend.comments = [
      {
        id: 'c1',
        sessionId: 's1',
        filePath: 'src/a.ts',
        line: 11,
        side: 'new',
        staged: false,
        body: 'rename',
        status: 'open',
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    render(DiffEditor);
    const send = await screen.findByRole('button', { name: /Send 1 comment to agent/ });
    await fireEvent.click(send);
    await waitFor(() =>
      expect(backend.calls.some((c) => c.path.endsWith('/review-comments/send'))).toBe(true),
    );
    await waitFor(() => expect(screen.getByText('Sent to agent')).toBeTruthy());
  });

  it('stages a hunk with the rendered revision and explains a 409 after refreshing', async () => {
    render(DiffEditor);
    await fireEvent.click(await screen.findByRole('button', { name: /Stage hunk/ }));
    await waitFor(() =>
      expect(backend.calls.some((c) => c.path.endsWith('/git/hunks/stage'))).toBe(true),
    );
    const stage = backend.calls.find((c) => c.path.endsWith('/git/hunks/stage'));
    expect(stage?.body).toEqual({
      file: 'src/a.ts',
      hunkIndex: 0,
      hunkHeader: '@@ -10,3 +10,3 @@ fn',
      revision: 'rev-1',
    });

    backend.conflictOnce = true;
    backend.hunks = fixtureHunks('rev-3');
    const before = backend.calls.filter((c) => c.path.includes('/git/hunks?')).length;
    await fireEvent.click(await screen.findByRole('button', { name: /Stage hunk/ }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toMatch(/Nothing was staged/);
    expect(alert.textContent).toMatch(/refreshed/);
    await waitFor(() =>
      expect(backend.calls.filter((c) => c.path.includes('/git/hunks?')).length).toBeGreaterThan(
        before,
      ),
    );
  });

  it('asks before reverting a hunk', async () => {
    render(DiffEditor);
    await fireEvent.click(await screen.findByRole('button', { name: /Revert hunk/ }));
    const dialog = await screen.findByRole('alertdialog');
    expect(backend.calls.some((c) => c.path.endsWith('/revert'))).toBe(false);
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Revert hunk' }));
    await waitFor(() =>
      expect(backend.calls.some((c) => c.path.endsWith('/git/hunks/revert'))).toBe(true),
    );
  });
});
