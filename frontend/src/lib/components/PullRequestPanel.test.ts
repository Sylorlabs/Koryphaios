import { fireEvent, render, screen, waitFor, within } from '@testing-library/svelte';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PullRequestStatusView, WSMessage } from '@koryphaios/shared';

const backend = vi.hoisted(() => ({
  view: null as PullRequestStatusView | null,
  sendGate: null as Promise<void> | null,
  calls: [] as string[],
  requestOwners: [] as string[],
  prs: [] as any[],
}));

vi.mock('$lib/utils/api-json', () => ({
  ApiRequestError: class extends Error {},
  requestSessionJson: vi.fn(async (_sessionId: string, path: string) => {
    backend.calls.push(path);
    backend.requestOwners.push(_sessionId);
    if (path === '/api/git/chat/pull-requests') return { ok: true, data: backend.prs };
    if (path.includes('/pull-request/status')) return { ok: true, data: backend.view };
    if (path.endsWith('/send-failures')) {
      await backend.sendGate;
      return { ok: true, data: { batchId: 'b', failingChecks: 1, reviewItems: 1, accepted: true } };
    }
    return { ok: true, data: { comments: [] } };
  }),
}));
vi.mock('$lib/stores/toast.svelte', () => ({ toastStore: { success: vi.fn(), error: vi.fn() } }));

import PullRequestPanel from './PullRequestPanel.svelte';
import { pullRequestStore } from '$lib/stores/review-loop.svelte';
import { publishRealtimeEvent } from '$lib/stores/realtime-bus';

const linked = (): PullRequestStatusView => ({
  linked: true,
  status: {
    number: 42,
    repository: 'o/r',
    url: 'https://github.com/o/r/pull/42',
    title: 'Add terminal',
    state: 'open',
    draft: false,
    reviewDecision: 'changes_requested',
    mergeable: 'conflicting',
    checks: [
      { name: 'unit', source: 'check-run', state: 'success' },
      {
        name: 'e2e',
        source: 'check-run',
        state: 'failure',
        url: 'https://github.com/o/r/actions/runs/1',
      },
      { name: 'lint', source: 'status-context', state: 'pending' },
    ],
    failingCheckCount: 1,
    pendingCheckCount: 1,
    reviews: [
      { id: 'r1', author: 'reviewer', state: 'changes_requested', body: 'Please add tests' },
    ],
    comments: [{ id: 'k1', author: 'bot', body: 'Coverage dropped' }],
    observedAt: 1,
    signature: 's',
  },
});

let session = 0;
let sessionId = '';
beforeEach(() => {
  sessionId = `pr-${++session}`;
  backend.calls = [];
  backend.requestOwners = [];
  backend.prs = [];
  backend.sendGate = null;
});

describe('PullRequestPanel', () => {
  it('explains an unlinked chat', async () => {
    backend.view = { linked: false, status: null };
    render(PullRequestPanel, { props: { sessionId } });
    expect(await screen.findByText(/not linked to a pull request/)).toBeTruthy();
    expect(backend.calls[0]).toBe(`/api/sessions/${sessionId}/pull-request/status?refresh=true`);
    expect(screen.queryByRole('button', { name: /Send failures/ })).toBeNull();
  });

  it('shows checks by outcome, the review decision, mergeability and feedback', async () => {
    backend.view = linked();
    const { container } = render(PullRequestPanel, { props: { sessionId } });
    expect(await screen.findByText('Changes requested')).toBeTruthy();
    expect(screen.getByText('Has conflicts')).toBeTruthy();
    expect(container.querySelector('[data-bucket="pass"]')?.textContent).toContain('unit');
    expect(container.querySelector('[data-bucket="fail"]')?.textContent).toContain('e2e');
    expect(container.querySelector('[data-bucket="pending"]')?.textContent).toContain('lint');
    expect(screen.getByText('Please add tests')).toBeTruthy();
    expect(screen.getByText('Coverage dropped')).toBeTruthy();
  });

  it('keeps a stale snapshot visible with the GitHub error', async () => {
    backend.view = { ...linked(), lastError: 'gh: rate limited' };
    render(PullRequestPanel, { props: { sessionId } });
    expect(await screen.findByText(/rate limited.*last known status/)).toBeTruthy();
    expect(screen.getByText('Add terminal')).toBeTruthy();
  });

  it('disables "Send failures to agent" while the send is in flight', async () => {
    backend.view = linked();
    let release!: () => void;
    backend.sendGate = new Promise<void>((r) => (release = r));
    render(PullRequestPanel, { props: { sessionId } });
    const button = await screen.findByRole('button', { name: /Send failures to agent/ });
    await fireEvent.click(button);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Sending/ }).hasAttribute('disabled')).toBe(true),
    );
    release();
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /Send failures to agent/ }).hasAttribute('disabled'),
      ).toBe(false),
    );
    expect(backend.calls.filter((p) => p.endsWith('/send-failures'))).toHaveLength(1);
  });

  it('applies session.pull_request_status pushes for its chat only', async () => {
    backend.view = linked();
    render(PullRequestPanel, { props: { sessionId } });
    await screen.findByText('Has conflicts');
    const next = linked().status!;
    publishRealtimeEvent({
      type: 'session.pull_request_status',
      sessionId: 'someone-else',
      payload: { sessionId: 'someone-else', status: { ...next, mergeable: 'mergeable' } },
    } as WSMessage);
    expect(screen.getByText('Has conflicts')).toBeTruthy();
    publishRealtimeEvent({
      type: 'session.pull_request_status',
      sessionId,
      payload: {
        sessionId,
        status: { ...next, mergeable: 'mergeable', failingCheckCount: 0, reviews: [] },
      },
    } as WSMessage);
    expect(await screen.findByText('Mergeable')).toBeTruthy();
    expect(pullRequestStore.actionableCount(sessionId)).toBe(0);
    expect(
      screen.getByRole('button', { name: /Send failures to agent/ }).hasAttribute('disabled'),
    ).toBe(true);
  });
});

it('lists open project PRs without linking or switching the chat and prioritizes matching branch names', async () => {
  backend.view = { linked: false, status: null };
  backend.prs = [
    {
      number: 1,
      title: 'Other branch',
      url: 'https://github.com/o/r/pull/1',
      state: 'open',
      headBranch: 'other',
      baseBranch: 'main',
    },
    {
      number: 2,
      title: 'Current branch',
      url: 'https://github.com/o/r/pull/2',
      state: 'open',
      headBranch: 'feature',
      baseBranch: 'main',
    },
    {
      number: 3,
      title: 'Closed PR',
      url: 'https://github.com/o/r/pull/3',
      state: 'closed',
      headBranch: 'feature',
      baseBranch: 'main',
    },
  ];
  render(PullRequestPanel, { props: { sessionId, branch: 'feature' } });
  await screen.findByText('#2 Current branch');
  expect(screen.getByText('Matching branch name')).toBeTruthy();
  expect(screen.queryByText('#3 Closed PR')).toBeNull();
  const links = within(
    screen.getByRole('region', { name: 'Project open pull requests' }),
  ).getAllByRole('link');
  expect(links.map((link) => link.textContent)).toEqual(['#2 Current branch', '#1 Other branch']);
  expect(backend.requestOwners.every((owner) => owner === sessionId)).toBe(true);
  expect(backend.calls).not.toContain('/api/git/chat/switch');
});

it('never labels an identically numbered PR from another repository as linked', async () => {
  backend.view = linked();
  backend.prs = [
    {
      number: 42,
      title: 'Different repository',
      url: 'https://github.com/other/repo/pull/42',
      repository: 'other/repo',
      state: 'open',
      headBranch: 'feature',
      baseBranch: 'main',
    },
  ];
  render(PullRequestPanel, { props: { sessionId, branch: 'feature' } });
  await screen.findByText('#42 Different repository');
  expect(screen.queryByText('Linked to this chat')).toBeNull();
});
