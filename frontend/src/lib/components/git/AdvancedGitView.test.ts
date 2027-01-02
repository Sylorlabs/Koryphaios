import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { beforeEach, expect, it, vi } from 'vitest';
import type { GitFileStatus } from '$lib/stores/git.svelte';

const request = vi.hoisted(() => vi.fn());
vi.mock('$lib/utils/api-json', () => ({ requestSessionJson: request, ApiRequestError: Error }));
vi.mock('$lib/stores/git.svelte', () => ({ gitStore: { refreshStatus: vi.fn() } }));
vi.mock('$lib/stores/sessions.svelte', () => ({ sessionStore: { activeSessionId: 'other' } }));
vi.mock('$lib/stores/toast.svelte', () => ({ toastStore: { success: vi.fn() } }));

import AdvancedGitView from './AdvancedGitView.svelte';
let files: GitFileStatus[];
let structured = false;
let pending: Promise<unknown> | null;
beforeEach(() => {
  files = [
    { path: 'src/a b.ts', status: 'modified', staged: false, additions: 2 },
    { path: 'new.txt', status: 'untracked', staged: false },
  ];
  pending = null;
  structured = false;
  request.mockReset().mockImplementation(async (id: string, path: string, init?: RequestInit) => {
    if (path === '/api/git/status') return { data: { isRepo: true, branch: id, status: files } };
    if (path.startsWith('/api/git/diff?'))
      return (id === 'alpha' && pending) || { data: { diff: '+' + id + ' patch' } };
    if (path.startsWith('/api/git/file?')) return { data: { content: 'New file preview' } };
    if (path.includes('/git/hunks?'))
      return {
        data: {
          revision: 'rev-1',
          hunks: structured
            ? [
                {
                  index: 0,
                  header: '@@ -1 +1 @@',
                  oldStart: 1,
                  newStart: 1,
                  lines: ['-old', '+new'],
                },
              ]
            : [],
        },
      };
    if (path.endsWith('/git/hunks/stage')) {
      files = [{ ...files[0], staged: true }];
      return { data: {} };
    }
    if (path.includes('review-comments')) return { data: { comments: [] } };
    if (path === '/api/git/stage') {
      const { file, unstage } = JSON.parse(String(init?.body));
      files = files.map((item) => (item.path === file ? { ...item, staged: !unstage } : item));
      return { ok: true };
    }
    if (path === '/api/git/commit') {
      files = files.filter((item) => !item.staged);
      return { ok: true };
    }
    throw new Error(path);
  });
});

it('previews files and stages and commits only within the requested session', async () => {
  render(AdvancedGitView, { sessionId: 'alpha' });
  expect(await screen.findByText('+alpha patch')).toBeVisible();
  await fireEvent.click(screen.getByRole('button', { name: 'Stage src/a b.ts' }));
  await screen.findByRole('button', { name: 'Unstage src/a b.ts' });
  expect(request).toHaveBeenCalledWith(
    'alpha',
    '/api/git/diff?file=src%2Fa%20b.ts&staged=true',
    expect.anything(),
  );
  await fireEvent.input(screen.getByLabelText('Commit message'), {
    target: { value: 'Update parser' },
  });
  await fireEvent.click(screen.getByRole('button', { name: 'Commit staged (1)' }));
  expect(await screen.findByText('New file preview')).toBeVisible();
  expect(request).toHaveBeenCalledWith('alpha', '/api/git/commit', {
    method: 'POST',
    body: JSON.stringify({ message: 'Update parser' }),
  });
  expect(request.mock.calls.every(([id]) => id === 'alpha')).toBe(true);
});

it('separates both sides of the same file, filters by path and pauses writes during active work', async () => {
  files.push({ ...files[0], staged: true });
  render(AdvancedGitView, { sessionId: 'alpha', busy: true });
  expect(await screen.findByTestId('workspace-changed-file-count')).toHaveTextContent(
    '2 changed files',
  );
  await fireEvent.click(
    await screen.findByRole('button', { name: 'View diff for src/a b.ts (staged)' }),
  );
  expect(screen.getByRole('button', { name: 'Unstage src/a b.ts' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Stage all' })).toBeDisabled();
  await fireEvent.input(screen.getByLabelText('Filter files'), { target: { value: 'NEW' } });
  expect(await screen.findByText('New file preview')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Stage all' })).toBeNull();
});

it('rereads changes from other tabs on return while keeping the commit draft', async () => {
  const { rerender } = render(AdvancedGitView, { sessionId: 'alpha' });
  await screen.findByText('+alpha patch');
  await fireEvent.input(screen.getByLabelText('Commit message'), { target: { value: 'Draft' } });
  await rerender({ active: false });
  files = [files[1]];
  await rerender({ active: true });
  expect(await screen.findByText('New file preview')).toBeVisible();
  expect(screen.getByLabelText('Commit message')).toHaveValue('Draft');
});

it('clears draft and ignores delayed previews after switching chats', async () => {
  let resolve!: (value: unknown) => void;
  pending = new Promise((done) => {
    resolve = done;
  });
  const { rerender } = render(AdvancedGitView, { sessionId: 'alpha' });
  await fireEvent.input(await screen.findByLabelText('Commit message'), {
    target: { value: 'My draft' },
  });
  await rerender({ sessionId: 'beta' });
  await screen.findByText('+beta patch');
  resolve({ data: { diff: '+stale patch' } });
  await pending;
  await waitFor(() => expect(screen.getByLabelText('Commit message')).toHaveValue(''));
  expect(screen.getByText('+beta patch')).toBeVisible();
  expect(screen.queryByText('+stale patch')).toBeNull();
});

it('refreshes the file list after a hunk action and notifies the quick controls', async () => {
  structured = true;
  const changed = vi.fn();
  window.addEventListener('kory:git-changed', changed, { once: true });
  render(AdvancedGitView, { sessionId: 'alpha' });
  await fireEvent.click(await screen.findByRole('button', { name: 'Stage hunk' }));
  await screen.findByRole('button', { name: 'Unstage src/a b.ts' });
  expect(changed.mock.calls[0][0].detail).toEqual({ sessionId: 'alpha' });
  expect(await screen.findByRole('button', { name: 'Unstage hunk' })).toBeEnabled();
});

it('distinguishes a failed request, a non-repository and a clean checkout', async () => {
  request
    .mockRejectedValueOnce(new Error('Git is unavailable'))
    .mockResolvedValueOnce({ data: { isRepo: false, status: [] } });
  files = [];
  render(AdvancedGitView, { sessionId: 'alpha' });
  await screen.findByText('Git is unavailable');
  const refresh = screen.getByRole('button', { name: 'Refresh changes' });
  await fireEvent.click(refresh);
  await screen.findByText('This workspace is not a Git repository.');
  await fireEvent.click(refresh);
  await screen.findByText('Working tree clean');
});
