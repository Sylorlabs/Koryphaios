<script lang="ts">
  import AlertTriangle from 'lucide-svelte/icons/alert-triangle';
  import History from 'lucide-svelte/icons/history';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import type { NoteDraftSummary } from '@koryphaios/shared';
  import { notesStore } from '$lib/stores/notes.svelte';
  import { projectDisplayName, projectStore } from '$lib/stores/project.svelte';
  import { formatBytes, type StrandedNoteDraft } from './panel-utils';

  interface Props {
    strandedDrafts: StrandedNoteDraft[];
    durableDrafts: NoteDraftSummary[];
    durableDraftsLoading: boolean;
    durableDraftError: string | null;
    /** Conflict/error banners are suppressed while the canvas view is active. */
    currentNoteId: string | undefined;
    activeView: string;
    overNoteBudget: boolean;
    overBudgetBy: number;
    onRecoverStranded: () => void;
    onDiscardStranded: () => void;
    onRecoverDurable: (summary: NoteDraftSummary) => void;
    onDiscardDurable: (summary: NoteDraftSummary) => void;
    onRefreshDurable: () => void;
    onAcceptDeletion: (event: MouseEvent) => void;
    onLoadRemote: () => void;
    onKeepLocal: () => void;
    onRetry: () => void;
  }

  let {
    strandedDrafts,
    durableDrafts,
    durableDraftsLoading,
    durableDraftError,
    currentNoteId,
    activeView,
    overNoteBudget,
    overBudgetBy,
    onRecoverStranded,
    onDiscardStranded,
    onRecoverDurable,
    onDiscardDurable,
    onRefreshDurable,
    onAcceptDeletion,
    onLoadRemote,
    onKeepLocal,
    onRetry,
  }: Props = $props();

  let strandedDraft = $derived(strandedDrafts[0] ?? null);
  let durableDraft = $derived(durableDrafts[0] ?? null);

  function retryLabel(): string {
    const kind = notesStore.failedOperation?.kind;
    if (kind === 'save-note') return 'Retry save';
    if (kind === 'delete-note') return 'Retry delete';
    if (kind === 'delete-attachment') return 'Retry attachment delete';
    if (kind === 'load-graph') return 'Retry graph';
    if (kind === 'sync-project') return 'Retry indexing';
    if (kind === 'import-memory') return 'Retry import';
    return 'Retry load';
  }
</script>

{#if strandedDraft}
  <div
    class="shrink-0 border-b px-4 py-2.5"
    style="border-color: color-mix(in srgb, var(--color-warning) 30%, var(--color-border)); background: var(--color-warning-bg);"
    role="alert"
  >
    <div class="flex flex-wrap items-center gap-3">
      <AlertTriangle size={15} class="shrink-0 text-[var(--color-warning)]" />
      <p class="min-w-56 flex-1 text-xs leading-5 text-[var(--color-text-primary)]">
        An unsaved draft for “{strandedDraft.noteTitle}” is being held from
        {projectDisplayName(strandedDraft.projectPath)}. It was not carried into
        {projectDisplayName(projectStore.currentPath) ||
          'the new workspace'}.{#if strandedDrafts.length > 1}
          {strandedDrafts.length - 1} more draft{strandedDrafts.length === 2 ? '' : 's'} are also
          held.{/if}
      </p>
      <button
        type="button"
        class="rounded-lg px-2.5 py-1.5 text-xs font-semibold hover:brightness-110"
        style="background: var(--color-warning); color: var(--color-surface-0);"
        onclick={onRecoverStranded}>Return and recover</button
      >
      <button
        type="button"
        class="rounded-lg border border-[var(--color-warning)]/30 px-2.5 py-1.5 text-xs text-[var(--color-warning)] hover:bg-[var(--color-warning-bg)]"
        onclick={onDiscardStranded}>Discard draft</button
      >
    </div>
  </div>
{/if}

{#if durableDraft}
  <div
    class="shrink-0 border-b px-4 py-2.5"
    style="border-color: color-mix(in srgb, var(--color-info) 30%, var(--color-border)); background: var(--color-info-bg);"
    role="status"
  >
    <div class="flex flex-wrap items-center gap-3">
      <History size={15} class="shrink-0 text-[var(--color-info)]" />
      <p class="min-w-56 flex-1 text-xs leading-5 text-[var(--color-text-primary)]">
        A crash-safe draft for “{durableDraft.title}” is available ({durableDraft.state}).
        {#if durableDrafts.length > 1}
          {durableDrafts.length - 1} more draft{durableDrafts.length === 2 ? '' : 's'} await review.
        {/if}
      </p>
      <button
        type="button"
        class="rounded-lg px-2.5 py-1.5 text-xs font-semibold hover:brightness-110 disabled:opacity-50"
        style="background: var(--color-info); color: var(--color-surface-0);"
        disabled={durableDraftsLoading}
        onclick={() => durableDraft && onRecoverDurable(durableDraft)}
      >
        {durableDraft.state === 'recoverable'
          ? 'Open draft'
          : durableDraft.state === 'conflict'
            ? 'Review draft'
            : 'Copy to new note'}
      </button>
      <button
        type="button"
        class="rounded-lg border border-[var(--color-border)] px-2.5 py-1.5 text-xs text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-3)] disabled:opacity-50"
        disabled={durableDraftsLoading}
        onclick={() => durableDraft && onDiscardDurable(durableDraft)}>Discard</button
      >
    </div>
  </div>
{:else if durableDraftError}
  <div
    class="shrink-0 border-b px-4 py-2 text-xs text-[var(--color-error)]"
    style="border-color: var(--color-border); background: var(--color-error-bg);"
    role="alert"
  >
    Draft recovery could not load: {durableDraftError}
    <button type="button" class="ml-2 underline" onclick={onRefreshDurable}
      >Retry</button
    >
  </div>
{/if}

{#if notesStore.conflict && notesStore.conflict.noteId === currentNoteId && activeView !== 'canvas'}
  <div
    class="shrink-0 border-b px-4 py-2.5"
    style="border-color: color-mix(in srgb, var(--color-warning) 30%, var(--color-border)); background: var(--color-warning-bg);"
    role="alert"
  >
    <div class="flex flex-wrap items-center gap-3">
      <AlertTriangle size={15} class="shrink-0 text-[var(--color-warning)]" />
      <p class="min-w-56 flex-1 text-xs leading-5 text-[var(--color-text-primary)]">
        {notesStore.conflict.sourceDeleted
          ? 'The project source file was deleted outside Koryphaios. Your draft is safe. Recreate the file or accept its deletion.'
          : 'A newer revision was saved elsewhere. Your draft has not been overwritten.'}
      </p>
      {#if notesStore.conflict.sourceDeleted}
        <button
          type="button"
          class="rounded-lg border border-[var(--color-warning)]/30 px-2.5 py-1.5 text-xs text-[var(--color-warning)] hover:bg-[var(--color-warning-bg)]"
          onclick={onAcceptDeletion}>Accept deletion</button
        >
      {:else}
        <button
          type="button"
          class="rounded-lg border border-[var(--color-warning)]/30 px-2.5 py-1.5 text-xs text-[var(--color-warning)] hover:bg-[var(--color-warning-bg)]"
          onclick={onLoadRemote}>Load newer version</button
        >
      {/if}
      <button
        type="button"
        class="rounded-lg px-2.5 py-1.5 text-xs font-semibold hover:brightness-110"
        style="background: var(--color-warning); color: var(--color-surface-0);"
        onclick={onKeepLocal}
        >{notesStore.conflict.sourceDeleted
          ? 'Recreate from my draft'
          : 'Keep my draft'}</button
      >
    </div>
  </div>
{:else if notesStore.error && activeView !== 'canvas'}
  <div
    class="shrink-0 border-b px-4 py-2.5"
    style="border-color: color-mix(in srgb, var(--color-error) 30%, var(--color-border)); background: var(--color-error-bg);"
    role="alert"
  >
    <div class="flex items-center gap-3">
      <AlertTriangle size={15} class="shrink-0 text-[var(--color-error)]" />
      <p class="min-w-0 flex-1 text-xs text-[var(--color-text-primary)]">{notesStore.error}</p>
      <button
        type="button"
        class="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs text-[var(--color-error)] hover:bg-[var(--color-surface-2)]"
        onclick={onRetry}><RefreshCw size={12} /> {retryLabel()}</button
      >
    </div>
  </div>
{/if}

{#if notesStore.indexLimitNotice && !notesStore.error && !notesStore.conflict && activeView !== 'canvas'}
  <div
    class="shrink-0 border-b px-4 py-2"
    style="border-color: color-mix(in srgb, var(--color-warning) 25%, var(--color-border)); background: var(--color-warning-bg);"
    role="status"
  >
    <div class="flex items-center gap-3">
      <AlertTriangle size={14} class="shrink-0 text-[var(--color-warning)]" />
      <p class="min-w-0 flex-1 text-xs leading-5 text-[var(--color-text-primary)]">
        {notesStore.indexLimitNotice}
      </p>
      <button
        type="button"
        class="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs text-[var(--color-warning)] hover:bg-[var(--color-surface-2)]"
        onclick={() => void notesStore.continueIndexing()}>Continue anyway</button
      >
      <button
        type="button"
        class="rounded-lg px-2.5 py-1.5 text-xs text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-2)]"
        onclick={() => notesStore.dismissIndexLimitNotice()}>Keep limit</button
      >
    </div>
  </div>
{/if}

{#if overNoteBudget}
  <div
    class="shrink-0 border-b px-4 py-2 text-xs text-[var(--color-text-primary)]"
    style="border-color: color-mix(in srgb, var(--color-error) 30%, var(--color-border)); background: var(--color-error-bg);"
    role="alert"
  >
    This draft is {formatBytes(overBudgetBy)} over its configured size budget. Shorten
    it or raise the budget before saving.
  </div>
{/if}
