<script lang="ts">
  import { untrack } from 'svelte';
  import X from 'lucide-svelte/icons/x';
  import FileText from 'lucide-svelte/icons/file-text';
  import Plus from 'lucide-svelte/icons/plus';
  import Minus from 'lucide-svelte/icons/minus';
  import Undo2 from 'lucide-svelte/icons/undo-2';
  import Send from 'lucide-svelte/icons/send';
  import Check from 'lucide-svelte/icons/check';
  import Trash2 from 'lucide-svelte/icons/trash-2';
  import MessageSquarePlus from 'lucide-svelte/icons/message-square-plus';
  import type {
    GitDiffHunk,
    GitFileHunks,
    GitHunkAction,
    ReviewComment,
    ReviewCommentSide,
  } from '@koryphaios/shared';
  import { gitStore } from '$lib/stores/git.svelte';
  import { sessionStore } from '$lib/stores/sessions.svelte';
  import { toastStore } from '$lib/stores/toast.svelte';
  import {
    HunkConflictError,
    actOnHunk,
    fetchFileHunks,
    reviewCommentStore,
  } from '$lib/stores/review-loop.svelte';
  import { isDemoMode } from '$lib/demo-flags';
  import { formatShortcut } from '$lib/utils/platform';
  import { diffRowsForHunk, rowAnchors, type DiffRow } from '$lib/utils/diff-hunk-rows';
  import ConfirmDialog from './ConfirmDialog.svelte';

  let { zenMode = false, embedded }: {
    zenMode?: boolean;
    embedded?: {
      sessionId: string;
      file: string;
      staged: boolean;
      diff: string | null;
      content: string | null;
      locked: boolean;
      revision: number;
      onMutation: (pending: boolean) => void;
    };
  } = $props();

  // Raw-text fallback for diffs the hunk API cannot describe (no chat, binary).
  function parseDiff(raw: string | null) {
    if (!raw) return [];
    return raw.split('\n').map((line) => {
      if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) {
        return { type: 'header', text: line };
      }
      if (line.startsWith('+')) return { type: 'add', text: line };
      if (line.startsWith('-')) return { type: 'remove', text: line };
      return { type: 'context', text: line };
    });
  }

  const currentDiff = $derived(embedded ? embedded.diff : gitStore.state.currentDiff);
  const currentFileContent = $derived(embedded ? embedded.content : gitStore.state.currentFileContent);
  const rawLines = $derived(parseDiff(currentDiff));
  const sessionId = $derived(embedded?.sessionId ?? sessionStore.activeSessionId ?? '');
  const file = $derived(embedded?.file ?? gitStore.state.activeDiff?.file ?? '');
  const staged = $derived(embedded?.staged ?? gitStore.state.activeDiff?.staged ?? false);
  const reviewEnabled = $derived(!isDemoMode && !!sessionId && !sessionId.startsWith('linked-') && !!file);

  let hunks = $state<GitFileHunks | null>(null);
  let hunksLoading = $state(false);
  let hunkNotice = $state('');
  let busyHunk = $state<number | null>(null);
  let pendingRevert = $state<GitDiffHunk | null>(null);
  let composer = $state<{ key: string; side: ReviewCommentSide; line: number; hunkHeader: string } | null>(null);
  let composerBody = $state('');
  let savingComment = $state(false);
  let hunkGeneration = 0;
  const refreshRevision = $derived(embedded?.revision);

  const comments = $derived(reviewEnabled ? reviewCommentStore.forFile(sessionId, file, staged) : []);
  const openCount = $derived(reviewEnabled ? reviewCommentStore.open(sessionId).length : 0);
  const sending = $derived(reviewEnabled && reviewCommentStore.isSending(sessionId));
  const commentError = $derived(reviewEnabled ? reviewCommentStore.error(sessionId) : null);

  const hunkRows = $derived(hunks ? hunks.hunks.map((hunk) => ({ hunk, rows: diffRowsForHunk(hunk) })) : []);

  /** Comments whose line is not on screen (the diff moved on); shown above the hunks. */
  const detachedComments = $derived.by(() => {
    if (!hunks) return [];
    const visible = new Set<string>();
    for (const { rows } of hunkRows) {
      for (const row of rows) {
        if (row.oldLine !== null) visible.add(`old:${row.oldLine}`);
        if (row.newLine !== null) visible.add(`new:${row.newLine}`);
      }
    }
    return comments.filter((c) => !visible.has(`${c.side}:${c.line}`));
  });

  function commentsAt(row: DiffRow): ReviewComment[] {
    const anchors = rowAnchors(row);
    return comments.filter((c) => anchors.includes(`${c.side}:${c.line}`));
  }

  async function loadHunks(id: string, path: string, isStaged: boolean): Promise<void> {
    const generation = ++hunkGeneration;
    hunksLoading = true;
    try {
      const next = await fetchFileHunks(id, path, isStaged);
      if (generation === hunkGeneration) hunks = next;
    } catch {
      // Untracked, binary or not a repo: the raw diff below still renders.
      if (generation === hunkGeneration) hunks = null;
    } finally {
      if (generation === hunkGeneration) hunksLoading = false;
    }
  }

  $effect(() => {
    const id = sessionId;
    const path = file;
    const isStaged = staged;
    const enabled = reviewEnabled;
    // Keep review drafts intact across status refreshes for the same file.
    void refreshRevision;
    untrack(() => {
      if (!embedded) {
        hunks = null;
        hunkNotice = '';
        composer = null;
      }
      if (!enabled) return;
      void loadHunks(id, path, isStaged);
    });
  });

  $effect(() => {
    const id = sessionId;
    if (!reviewEnabled) return;
    untrack(() => void reviewCommentStore.load(id));
  });

  async function runHunkAction(action: GitHunkAction, hunk: GitDiffHunk): Promise<void> {
    if (!hunks || busyHunk !== null || embedded?.locked) return;
    const id = sessionId;
    const path = file;
    const onMutation = embedded?.onMutation;
    onMutation?.(true);
    busyHunk = hunk.index;
    hunkNotice = '';
    try {
      await actOnHunk(id, action, {
        file: path,
        hunkIndex: hunk.index,
        hunkHeader: hunk.header,
        revision: hunks.revision,
      });
      const verb = action === 'stage' ? 'Staged' : action === 'unstage' ? 'Unstaged' : 'Reverted';
      toastStore.success(`${verb} hunk`);
    } catch (error) {
      if (error instanceof HunkConflictError) {
        hunkNotice = `Nothing was ${action === 'revert' ? 'reverted' : `${action}d`}: ${error.message} The diff has been refreshed — check the hunk and try again.`;
      } else {
        hunkNotice = error instanceof Error ? error.message : `Could not ${action} the hunk`;
      }
    } finally {
      busyHunk = null;
      if (onMutation) onMutation(false);
      else if (id === sessionId && path === file) await loadHunks(id, path, staged);
      void gitStore.refreshStatus();
    }
  }

  function openComposer(row: DiffRow, side: ReviewCommentSide, hunkHeader: string): void {
    const line = side === 'old' ? row.oldLine : row.newLine;
    if (line === null) return;
    composer = { key: `${side}:${line}`, side, line, hunkHeader };
    composerBody = '';
  }

  async function saveComment(): Promise<void> {
    if (!composer || !composerBody.trim() || savingComment) return;
    savingComment = true;
    const saved = await reviewCommentStore.add(sessionId, {
      filePath: file,
      line: composer.line,
      side: composer.side,
      body: composerBody.trim(),
      hunkHeader: composer.hunkHeader,
      staged,
    });
    savingComment = false;
    if (saved) {
      composer = null;
      composerBody = '';
    }
  }

  function onComposerKey(event: KeyboardEvent): void {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void saveComment();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      composer = null;
    }
  }

  async function sendComments(): Promise<void> {
    const result = await reviewCommentStore.send(sessionId);
    if (!result) return;
    const count = result.commentIds.length;
    toastStore.success(
      `${result.accepted === 'queued' ? 'Queued' : 'Sent'} ${count} comment${count === 1 ? '' : 's'} to the agent`,
    );
  }

</script>

{#snippet commentCard(comment: ReviewComment)}
  <div class="comment" class:resolved={comment.status === 'resolved'} data-testid="review-comment">
    <div class="comment-meta">
      <span>{comment.side === 'old' ? 'Old' : 'New'} line {comment.line}</span>
      {#if comment.status === 'resolved'}<span class="chip">Resolved</span>
      {:else if comment.sentBatchId}<span class="chip sent">Sent to agent</span>{/if}
      <span class="spacer"></span>
      {#if comment.status === 'open'}
        <button
          type="button"
          class="icon-button"
          aria-label="Resolve comment"
          title="Resolve"
          onclick={() => void reviewCommentStore.resolve(sessionId, comment.id)}><Check size={12} /></button
        >
      {/if}
      <button
        type="button"
        class="icon-button"
        aria-label="Delete comment"
        title="Delete"
        onclick={() => void reviewCommentStore.remove(sessionId, comment.id)}><Trash2 size={12} /></button
      >
    </div>
    <p class="comment-body">{comment.body}</p>
  </div>
{/snippet}

{#snippet composerForm()}
  <div class="composer" data-testid="comment-composer">
    <textarea
      aria-label="Review comment"
      placeholder={`Comment for the agent (${formatShortcut('Mod+Enter')} to save)`}
      bind:value={composerBody}
      onkeydown={onComposerKey}
      maxlength="8000"
      rows="3"
    ></textarea>
    <div class="composer-actions">
      <button type="button" class="text-button" onclick={() => (composer = null)}>Cancel</button>
      <button
        type="button"
        class="primary-button"
        disabled={!composerBody.trim() || savingComment}
        onclick={() => void saveComment()}>{savingComment ? 'Saving…' : 'Add comment'}</button
      >
    </div>
  </div>
{/snippet}

<div class:embedded={!!embedded} class="h-full flex flex-col bg-[var(--color-surface-0)]">
  <!-- Header -->
  <div
    class="flex items-center justify-between gap-2 border-b border-[var(--color-border)] bg-[var(--color-surface-1)] px-4 py-2 {zenMode ? 'pr-28' : 'pr-4'} shrink-0"
  >
    <div class="flex min-w-0 items-center gap-2">
      <span class="text-xs px-1.5 py-0.5 rounded bg-[var(--color-surface-3)] text-[var(--color-text-muted)]">
        {staged ? 'Staged' : 'Working Tree'}
      </span>
      <span title={file} class="truncate font-mono text-xs font-semibold text-[var(--color-text-primary)]">{file}</span>
    </div>
    <div class="flex items-center gap-2">
      {#if reviewEnabled}
        <button
          type="button"
          class="send-button"
          disabled={openCount === 0 || sending}
          title={openCount === 0 ? 'Add a comment on a line first' : 'Send every open comment to the agent as one message'}
          onclick={() => void sendComments()}
        >
          <Send size={12} />
          {sending ? 'Sending…' : `Send ${openCount} comment${openCount === 1 ? '' : 's'} to agent`}
        </button>
      {/if}
      {#if !embedded}
        <button
          class="rounded p-1 text-[var(--color-text-muted)] hover:bg-[var(--color-surface-3)]"
          onclick={() => gitStore.closeDiff()}
          aria-label="Close diff"
          title="Close diff"
        >
          <X size={14} />
        </button>
      {/if}
    </div>
  </div>

  {#if hunkNotice}
    <p class="notice" role="alert">
      {hunkNotice}
      <button type="button" class="text-button" onclick={() => (hunkNotice = '')}>Dismiss</button>
    </p>
  {/if}
  {#if commentError}
    <p class="notice" role="alert">
      {commentError}
      <button type="button" class="text-button" onclick={() => reviewCommentStore.clearError(sessionId)}>Dismiss</button>
    </p>
  {/if}

  <!-- Diff Content -->
  <div class="flex-1 overflow-auto p-4 font-mono text-xs">
    {#if hunks && hunks.hunks.length > 0}
      {#if detachedComments.length}
        <section class="detached" aria-label="Comments not on the current diff">
          <p class="detached-title">Comments on lines no longer in this diff</p>
          {#each detachedComments as comment (comment.id)}
            {@render commentCard(comment)}
          {/each}
        </section>
      {/if}
      {#each hunkRows as { hunk, rows } (hunk.index + ':' + hunk.header)}
        <section class="hunk" aria-label={`Hunk ${hunk.header}`} data-testid="diff-hunk">
          <div class="hunk-header">
            <span class="hunk-title">{hunk.header}</span>
            <span class="spacer"></span>
            {#if staged}
              <button
                type="button"
                class="hunk-button"
                disabled={busyHunk !== null || embedded?.locked}
                onclick={() => void runHunkAction('unstage', hunk)}><Minus size={11} /> Unstage hunk</button
              >
            {:else}
              <button
                type="button"
                class="hunk-button"
                disabled={busyHunk !== null || embedded?.locked}
                onclick={() => void runHunkAction('stage', hunk)}><Plus size={11} /> Stage hunk</button
              >
              <button
                type="button"
                class="hunk-button danger"
                disabled={busyHunk !== null || embedded?.locked}
                onclick={() => (pendingRevert = hunk)}><Undo2 size={11} /> Revert hunk</button
              >
            {/if}
          </div>
          {#each rows as row, rowIndex (rowIndex)}
            <div class="diff-row {row.kind}">
              <button
                type="button"
                class="gutter"
                disabled={row.oldLine === null}
                aria-label={row.oldLine === null ? undefined : `Comment on old line ${row.oldLine}`}
                tabindex={row.oldLine === null ? -1 : 0}
                onclick={() => openComposer(row, 'old', hunk.header)}>{row.oldLine ?? ''}</button
              >
              <button
                type="button"
                class="gutter"
                disabled={row.newLine === null}
                aria-label={row.newLine === null ? undefined : `Comment on new line ${row.newLine}`}
                tabindex={row.newLine === null ? -1 : 0}
                onclick={() => openComposer(row, 'new', hunk.header)}>{row.newLine ?? ''}</button
              >
              <span class="diff-text">{row.text}</span>
              {#if row.kind !== 'meta'}
                <button
                  type="button"
                  class="add-comment"
                  aria-label={`Add comment at ${row.kind === 'remove' ? `old line ${row.oldLine}` : `new line ${row.newLine}`}`}
                  title="Comment on this line"
                  onclick={() => openComposer(row, row.kind === 'remove' ? 'old' : 'new', hunk.header)}
                  ><MessageSquarePlus size={12} /></button
                >
              {/if}
            </div>
            {#each commentsAt(row) as comment (comment.id)}
              {@render commentCard(comment)}
            {/each}
            {#if composer && rowAnchors(row).includes(composer.key)}
              {@render composerForm()}
            {/if}
          {/each}
        </section>
      {/each}
    {:else if (hunksLoading || (embedded && currentDiff === null && currentFileContent === null)) && !currentDiff}
      <div class="flex items-center justify-center h-full text-[var(--color-text-muted)]">Loading...</div>
    {:else if currentDiff && currentDiff.trim() !== ''}
      {#each rawLines as line}
        <div
          class="whitespace-pre-wrap {line.type === 'add'
            ? 'bg-[var(--color-success-bg)] text-[var(--color-success)]'
            : line.type === 'remove'
              ? 'bg-[var(--color-error-bg)] text-[var(--color-error)]'
              : line.type === 'header'
                ? 'text-[var(--color-info)] opacity-70'
                : 'text-[var(--color-text-secondary)]'}"
        >
          {line.text}
        </div>
      {/each}
    {:else if currentFileContent !== null}
      <div class="text-[var(--color-text-muted)] mb-4 flex items-center gap-2 pb-2 border-b border-[var(--color-border)]">
        <FileText size={14} />
        <span>{embedded ? 'Untracked file' : 'No differences detected. Showing full file content:'}</span>
      </div>
      <div class="text-[var(--color-text-secondary)] whitespace-pre-wrap">
        {currentFileContent}
      </div>
    {:else}
      <div class="flex items-center justify-center h-full text-[var(--color-text-muted)]">
        {#if !embedded && !currentDiff && currentFileContent === null}
          Loading...
        {:else}
          No content available for this file.
        {/if}
      </div>
    {/if}
  </div>
</div>

<ConfirmDialog
  open={pendingRevert !== null}
  title="Revert this hunk?"
  message={pendingRevert
    ? `This discards the working-tree change ${pendingRevert.header} in ${file}. It cannot be undone from Koryphaios.`
    : ''}
  confirmLabel="Revert hunk"
  variant="danger"
  onConfirm={() => {
    const hunk = pendingRevert;
    pendingRevert = null;
    if (hunk) void runHunkAction('revert', hunk);
  }}
  onCancel={() => (pendingRevert = null)}
/>

<style>
  .embedded > div:first-child {
    flex-wrap: wrap;
    padding: 8px 12px;
  }
  .embedded > div:first-child > div:first-child { max-width: 100%; }
  .embedded .hunk-button { flex-shrink: 0; }
  .embedded .hunk-header { flex-wrap: wrap; }
  .embedded .hunk-title { flex: 1 1 110px; }
  .embedded > div:last-child { padding: 10px; overflow-wrap: anywhere; }

  .send-button,
  .primary-button {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 8px;
    border-radius: 6px;
    border: 1px solid var(--color-border);
    background: var(--color-surface-2);
    color: var(--color-text-primary);
    font-size: var(--text-xs, 11px);
    cursor: pointer;
  }

  .primary-button {
    background: var(--color-accent);
    color: var(--color-on-accent);
    border-color: transparent;
  }

  .send-button:disabled,
  .primary-button:disabled,
  .hunk-button:disabled {
    opacity: 0.5;
    cursor: default;
  }

  .text-button {
    border: 0;
    background: transparent;
    color: var(--color-accent);
    font-size: var(--text-xs, 11px);
    cursor: pointer;
  }

  .notice {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    padding: 6px 16px;
    font-size: var(--text-xs, 11px);
    color: var(--color-warning);
    background: var(--color-warning-bg);
    border-bottom: 1px solid var(--color-border);
  }

  .hunk {
    margin-bottom: 12px;
    border: 1px solid var(--color-border);
    border-radius: 6px;
    overflow: hidden;
  }

  .hunk-header {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 3px 8px;
    background: var(--color-surface-1);
    color: var(--color-info);
    border-bottom: 1px solid var(--color-border);
  }

  .hunk-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .spacer {
    flex: 1;
  }

  .hunk-button {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    padding: 1px 6px;
    border-radius: 4px;
    border: 1px solid var(--color-border);
    background: var(--color-surface-2);
    color: var(--color-text-secondary);
    font-family: var(--font-sans);
    font-size: 10px;
    cursor: pointer;
  }

  .hunk-button:hover:not(:disabled) {
    color: var(--color-text-primary);
    background: var(--color-surface-3);
  }

  .hunk-button.danger:hover:not(:disabled) {
    color: var(--color-error);
  }

  .diff-row {
    display: flex;
    align-items: flex-start;
    color: var(--color-text-secondary);
  }

  .diff-row.add {
    background: var(--color-success-bg);
    color: var(--color-success);
  }

  .diff-row.remove {
    background: var(--color-error-bg);
    color: var(--color-error);
  }

  .diff-row.meta {
    color: var(--color-text-muted);
  }

  .gutter {
    flex-shrink: 0;
    width: 3.2em;
    padding: 0 6px 0 0;
    text-align: right;
    border: 0;
    background: transparent;
    color: var(--color-text-muted);
    font: inherit;
    cursor: pointer;
    user-select: none;
  }

  .gutter:disabled {
    cursor: default;
  }

  .gutter:hover:not(:disabled) {
    color: var(--color-accent);
  }

  .diff-text {
    flex: 1;
    min-width: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    padding-left: 6px;
  }

  .add-comment {
    flex-shrink: 0;
    opacity: 0;
    border: 0;
    background: transparent;
    color: var(--color-accent);
    padding: 0 6px;
    cursor: pointer;
  }

  .diff-row:hover .add-comment,
  .add-comment:focus-visible {
    opacity: 1;
  }

  .comment,
  .composer {
    margin: 4px 8px 6px 7em;
    padding: 6px 8px;
    border-radius: 6px;
    border: 1px solid var(--color-border);
    background: var(--color-surface-1);
    font-family: var(--font-sans);
    color: var(--color-text-primary);
  }

  .comment.resolved {
    opacity: 0.65;
  }

  .comment-meta {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 10px;
    color: var(--color-text-muted);
  }

  .comment-body {
    margin: 3px 0 0;
    white-space: pre-wrap;
    font-size: var(--text-xs, 12px);
  }

  .chip {
    padding: 0 6px;
    border-radius: 999px;
    background: var(--color-surface-3);
  }

  .chip.sent {
    background: var(--color-info-bg);
    color: var(--color-info);
  }

  .icon-button {
    display: inline-flex;
    padding: 2px;
    border: 0;
    border-radius: 4px;
    background: transparent;
    color: var(--color-text-muted);
    cursor: pointer;
  }

  .icon-button:hover {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }

  .composer textarea {
    width: 100%;
    resize: vertical;
    padding: 4px 6px;
    border-radius: 5px;
    border: 1px solid var(--color-border);
    background: var(--color-surface-0);
    color: var(--color-text-primary);
    font: inherit;
    font-size: var(--text-xs, 12px);
  }

  .composer-actions {
    display: flex;
    justify-content: flex-end;
    gap: 6px;
    margin-top: 4px;
  }

  .detached {
    margin-bottom: 12px;
  }

  .detached-title {
    margin: 0 0 4px;
    font-family: var(--font-sans);
    color: var(--color-text-muted);
  }

  .detached .comment {
    margin-left: 0;
  }
</style>
