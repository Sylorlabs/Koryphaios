<script lang="ts">
  import { untrack } from 'svelte';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import CircleCheck from 'lucide-svelte/icons/circle-check';
  import CircleX from 'lucide-svelte/icons/circle-x';
  import CircleDashed from 'lucide-svelte/icons/circle-dashed';
  import LoaderCircle from 'lucide-svelte/icons/loader-circle';
  import GitPullRequest from 'lucide-svelte/icons/git-pull-request';
  import Send from 'lucide-svelte/icons/send';
  import type { ChatPullRequest, PullRequestStatusSnapshot } from '@koryphaios/shared';
  import { pullRequestStore } from '$lib/stores/review-loop.svelte';
  import { checkBucket } from '$lib/stores/pull-request-status.svelte';
  import { requestSessionJson } from '$lib/utils/api-json';
  import { toastStore } from '$lib/stores/toast.svelte';

  let { sessionId, branch = '' }: { sessionId: string; branch?: string } = $props();
  let openRequests = $state<ChatPullRequest[]>([]);
  let listLoading = $state(false);
  let listError = $state('');
  let listGeneration = 0;
  let controller: AbortController | undefined;
  const orderedRequests = $derived([...openRequests].sort((a,b) => Number(b.headBranch === branch) - Number(a.headBranch === branch)));
  async function loadProjectRequests(id: string) {
    if (!id) return;
    controller?.abort();
    const request = new AbortController(); controller = request;
    const generation = ++listGeneration;
    listLoading = true; listError = '';
    try {
      const { data } = await requestSessionJson<{ data: ChatPullRequest[] }>(id, '/api/git/chat/pull-requests', { signal: request.signal });
      if (!request.signal.aborted && id === sessionId && generation === listGeneration) {
        if (!Array.isArray(data)) throw new Error('GitHub returned an invalid pull request list.');
        openRequests = data.filter((item) => item.state === 'open');
      }
    } catch (error) {
      if (!request.signal.aborted && id === sessionId && generation === listGeneration) listError = error instanceof Error ? error.message : 'Could not read project pull requests.';
    } finally {
      if (!request.signal.aborted && id === sessionId && generation === listGeneration) listLoading = false;
    }
  }

  const view = $derived(pullRequestStore.view(sessionId));
  const status = $derived<PullRequestStatusSnapshot | null>(view?.status ?? null);
  const loading = $derived(pullRequestStore.isLoading(sessionId));
  const sending = $derived(pullRequestStore.isSending(sessionId));
  const requestError = $derived(pullRequestStore.error(sessionId));
  const actionable = $derived(pullRequestStore.actionableCount(sessionId));

  $effect(() => {
    const id = sessionId;
    openRequests = []; listError = ''; listLoading = false;
    untrack(() => { void pullRequestStore.load(id, { refresh: true }); void loadProjectRequests(id); });
    return () => { listGeneration++; controller?.abort(); };
  });

  const DECISION_LABEL: Record<PullRequestStatusSnapshot['reviewDecision'], string> = {
    approved: 'Approved',
    changes_requested: 'Changes requested',
    review_required: 'Review required',
    none: 'No review decision',
  };
  const MERGEABLE_LABEL: Record<PullRequestStatusSnapshot['mergeable'], string> = {
    mergeable: 'Mergeable',
    conflicting: 'Has conflicts',
    unknown: 'Mergeability unknown',
  };
  const REVIEW_STATE_LABEL: Record<string, string> = {
    approved: 'approved',
    changes_requested: 'requested changes',
    commented: 'commented',
    dismissed: 'dismissed',
    pending: 'pending',
  };

  function tone(value: string): string {
    if (value === 'approved' || value === 'mergeable') return 'good';
    if (value === 'changes_requested' || value === 'conflicting') return 'bad';
    return 'neutral';
  }

  async function sendFailures(): Promise<void> {
    const result = await pullRequestStore.sendFailures(sessionId);
    if (!result) return;
    const parts = [
      result.failingChecks ? `${result.failingChecks} failing check${result.failingChecks === 1 ? '' : 's'}` : '',
      result.reviewItems ? `${result.reviewItems} review item${result.reviewItems === 1 ? '' : 's'}` : '',
    ].filter(Boolean);
    toastStore.success(
      `${result.accepted === 'queued' ? 'Queued' : 'Sent'} ${parts.join(' and ') || 'pull request feedback'} to the agent`,
    );
  }
</script>

<div class="pr-panel" data-testid="pull-request-panel">
  <div class="pr-toolbar">
    <div class="pr-title">
      <GitPullRequest size={13} aria-hidden="true" />
      {#if status}
        <a href={status.url} target="_blank" rel="noopener noreferrer">#{status.number}</a>
        <span class="title-text">{status.title}</span>
        <span class="chip {status.state}">{status.draft ? 'Draft' : status.state}</span>
      {:else}
        <span>Pull request</span>
      {/if}
    </div>
    <div class="pr-actions">
      <button
        type="button"
        class="icon-button"
        aria-label="Refresh pull request status"
        title="Refresh from GitHub"
        disabled={loading || listLoading}
        onclick={() => { void pullRequestStore.load(sessionId, { refresh: true }); void loadProjectRequests(sessionId); }}
      >
        <span class:spin={loading}><RefreshCw size={13} /></span>
      </button>
      {#if view?.linked}
        <button
          type="button"
          class="send-button"
          disabled={sending || actionable === 0}
          title={actionable === 0
            ? 'No failing checks or change requests to send'
            : 'Send failing checks and review feedback to the agent'}
          onclick={() => void sendFailures()}
        >
          {#if sending}<LoaderCircle size={12} class="spin" />{:else}<Send size={12} />{/if}
          {sending ? 'Sending…' : 'Send failures to agent'}
        </button>
      {/if}
    </div>
  </div>

  {#if requestError}
    <p class="banner error" role="alert">{requestError}</p>
  {/if}
  {#if view?.lastError}
    <p class="banner warning" role="status">
      GitHub could not be read: {view.lastError}{status ? ' Showing the last known status.' : ''}
    </p>
  {/if}

  <div class="pr-body">
    {#if !view}
      <p class="empty" role="status">{loading ? 'Reading the pull request…' : 'Pull request status is unavailable.'}</p>
    {:else if !view.linked}
      <p class="muted">
        This chat is not linked to a pull request. Project pull requests are listed below; choose one from the chat’s Git control to link its checks.
      </p>
    {:else if !status}
      <p class="empty" role="status">{loading ? 'Reading the pull request…' : 'No status has been read yet.'}</p>
    {:else}
      <div class="summary">
        <span class="chip {tone(status.reviewDecision)}">{DECISION_LABEL[status.reviewDecision]}</span>
        <span class="chip {tone(status.mergeable)}">{MERGEABLE_LABEL[status.mergeable]}</span>
        <span class="muted">
          {status.checks.length} check{status.checks.length === 1 ? '' : 's'} · {status.failingCheckCount} failing · {status.pendingCheckCount} pending
        </span>
      </div>

      <section aria-label="Checks">
        <h3>Checks</h3>
        {#if status.checks.length === 0}
          <p class="muted">No checks reported.</p>
        {:else}
          <ul class="checks">
            {#each status.checks as check (`${check.source}:${check.workflowName ?? ''}:${check.name}`)}
              {@const bucket = checkBucket(check.state)}
              <li class="check {bucket}" data-bucket={bucket}>
                {#if bucket === 'pass'}<CircleCheck size={13} aria-hidden="true" />
                {:else if bucket === 'fail'}<CircleX size={13} aria-hidden="true" />
                {:else if bucket === 'pending'}<LoaderCircle size={13} aria-hidden="true" />
                {:else}<CircleDashed size={13} aria-hidden="true" />{/if}
                <span class="sr-only">{bucket === 'pass' ? 'Passed' : bucket === 'fail' ? 'Failed' : bucket === 'pending' ? 'Pending' : 'Skipped'}:</span>
                {#if check.url}
                  <a href={check.url} target="_blank" rel="noopener noreferrer">{check.name}</a>
                {:else}
                  <span>{check.name}</span>
                {/if}
                {#if check.workflowName}<span class="muted">{check.workflowName}</span>{/if}
                <span class="muted state">{check.state.replace('_', ' ')}</span>
              </li>
            {/each}
          </ul>
        {/if}
      </section>

      {#if status.reviews.length}
        <section aria-label="Reviews">
          <h3>Reviews</h3>
          <ul class="feedback">
            {#each status.reviews as review (review.id)}
              <li>
                <strong>{review.author}</strong>
                <span class="chip {review.state === 'approved' ? 'good' : review.state === 'changes_requested' ? 'bad' : 'neutral'}">
                  {REVIEW_STATE_LABEL[review.state] ?? review.state}
                </span>
                {#if review.body}<p>{review.body}</p>{/if}
              </li>
            {/each}
          </ul>
        </section>
      {/if}

      {#if status.comments.length}
        <section aria-label="Review comments">
          <h3>Comments</h3>
          <ul class="feedback">
            {#each status.comments as comment (comment.id)}
              <li>
                <strong>{comment.author}</strong>
                {#if comment.url}<a class="muted" href={comment.url} target="_blank" rel="noopener noreferrer">view</a>{/if}
                <p>{comment.body}</p>
              </li>
            {/each}
          </ul>
        </section>
      {/if}
    {/if}
    <section aria-label="Project open pull requests" class="project-prs">
      <h3>Project open pull requests</h3>
      <p class="muted">Initial page, up to 30 open pull requests from this project.</p>
      {#if listError}<p class="banner warning" role="status">{listError}{openRequests.length ? ' Showing the last known list.' : ''}</p>{/if}
      {#if listLoading && !openRequests.length}<p role="status" class="muted">Reading project pull requests…</p>
      {:else if !openRequests.length && !listError}<p class="muted">No open pull requests.</p>
      {:else}
        <ul class="project-pr-list">
          {#each orderedRequests as pr (pr.number)}
            <li>
              <a href={pr.url} target="_blank" rel="noopener noreferrer">#{pr.number} {pr.title}</a>
              {#if pr.headBranch === branch && branch}<span class="chip">Matching branch name</span>{/if}
              {#if status?.number === pr.number && status.repository === pr.repository && status.url === pr.url}<span class="chip good">Linked to this chat</span>{/if}
              {#if pr.draft}<span class="chip">Draft</span>{/if}
              <span class="muted pr-branches">{pr.headBranch} → {pr.baseBranch}</span>
            </li>
          {/each}
        </ul>
      {/if}
    </section>
  </div>
</div>

<style>
  .project-prs { margin-top:12px; }
  .project-pr-list { display:flex; flex-direction:column; gap:8px; list-style:none; padding:0; }
  .project-pr-list li { display:flex; flex-wrap:wrap; align-items:center; gap:6px; }
  .pr-branches { flex-basis:100%; }

  .pr-panel {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    background: var(--color-surface-0);
    color: var(--color-text-primary);
    font-size: var(--text-xs, 12px);
  }

  .pr-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 3px 8px;
    min-height: 30px;
    border-bottom: 1px solid var(--color-border);
    background: var(--color-surface-1);
  }

  .pr-title {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  .title-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .pr-actions {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
  }

  a {
    color: var(--color-accent);
    text-decoration: none;
  }

  a:hover {
    text-decoration: underline;
  }

  .icon-button {
    display: inline-flex;
    padding: 4px;
    border: 0;
    border-radius: 5px;
    background: transparent;
    color: var(--color-text-muted);
    cursor: pointer;
  }

  .icon-button:hover:not(:disabled) {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }

  .send-button {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 8px;
    border-radius: 6px;
    border: 1px solid var(--color-border);
    background: var(--color-surface-2);
    color: var(--color-text-primary);
    cursor: pointer;
  }

  .send-button:disabled,
  .icon-button:disabled {
    opacity: 0.5;
    cursor: default;
  }

  .banner {
    margin: 0;
    padding: 4px 10px;
  }

  .banner.error {
    color: var(--color-error);
    background: var(--color-error-bg);
  }

  .banner.warning {
    color: var(--color-warning);
    background: var(--color-warning-bg);
  }

  .pr-body {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 8px 10px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .empty,
  .muted {
    color: var(--color-text-muted);
  }

  .empty {
    margin: auto;
    text-align: center;
    max-width: 420px;
  }

  .summary {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }

  h3 {
    margin: 0 0 4px;
    font-size: var(--text-xs, 11px);
    font-weight: var(--font-semibold, 600);
    color: var(--color-text-secondary);
  }

  ul {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 3px;
  }

  .check {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .check.pass {
    color: var(--color-success);
  }

  .check.fail {
    color: var(--color-error);
  }

  .check.pending {
    color: var(--color-warning);
  }

  .check.skipped {
    color: var(--color-text-muted);
  }

  .check a,
  .check span:not(.muted) {
    color: var(--color-text-primary);
  }

  .check .state {
    margin-left: auto;
  }

  .feedback li {
    padding: 4px 0;
    border-bottom: 1px solid var(--color-border);
  }

  .feedback p {
    margin: 2px 0 0;
    white-space: pre-wrap;
    color: var(--color-text-secondary);
  }

  .chip {
    padding: 1px 6px;
    border-radius: 999px;
    font-size: 10px;
    background: var(--color-surface-3);
    color: var(--color-text-secondary);
    text-transform: capitalize;
  }

  .chip.good,
  .chip.merged {
    background: var(--color-success-bg);
    color: var(--color-success);
  }

  .chip.bad,
  .chip.closed {
    background: var(--color-error-bg);
    color: var(--color-error);
  }

  .chip.open {
    background: var(--color-info-bg);
    color: var(--color-info);
  }

  .spin,
  :global(.spin) {
    display: inline-flex;
    animation: pr-spin 1s linear infinite;
  }

  @keyframes pr-spin {
    to {
      transform: rotate(360deg);
    }
  }

  .sr-only {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
  }
</style>
