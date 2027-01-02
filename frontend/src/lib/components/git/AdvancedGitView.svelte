<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import GitBranch from 'lucide-svelte/icons/git-branch';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import GitCommitHorizontal from 'lucide-svelte/icons/git-commit-horizontal';
  import Search from 'lucide-svelte/icons/search';
  import Plus from 'lucide-svelte/icons/plus';
  import Minus from 'lucide-svelte/icons/minus';
  import CheckCircle2 from 'lucide-svelte/icons/check-circle-2';
  import { gitStore, type GitFileStatus } from '$lib/stores/git.svelte';
  import { requestSessionJson } from '$lib/utils/api-json';
  import DiffEditor from '../DiffEditor.svelte';
  import PullRequestPanel from '../PullRequestPanel.svelte';

  let {
    sessionId,
    active = true,
    busy = false,
    revision = 0,
    section = 'files',
    onSection = () => {},
  }: { sessionId: string; active?: boolean; busy?: boolean; revision?: number; section?: 'files' | 'pull-request'; onSection?: (section: 'files' | 'pull-request') => void } = $props();

  interface Status {
    isRepo: boolean;
    branch: string;
    status: GitFileStatus[];
    conflicts?: string[];
    ahead: number;
    behind: number;
  }
  let status = $state.raw<Status | null>(null);
  let loading = $state(false);
  let action = $state('');
  let error = $state('');
  let filter = $state('');
  let message = $state('');
  let selection = $state('');
  let diff = $state.raw<string | null>(null);
  let content = $state.raw<string | null>(null);
  let previewError = $state('');
  let refreshCount = $state(0);
  let epoch = 0;
  let request = 0;
  // Re-evaluating the surrounding tab must not reset drafts for the same chat.
  const owner = $derived(sessionId);
  const files = $derived(status?.status ?? []);
  const changedFileCount = $derived(new Set(files.map((item) => item.path)).size);
  const visible = $derived(
    files.filter((item) => item.path.toLowerCase().includes(filter.trim().toLowerCase())),
  );
  const groups = $derived(
    [false, true].map((staged) => ({
      staged,
      items: visible.filter((item) => item.staged === staged),
    })),
  );
  const stagedCount = $derived(files.filter((item) => item.staged).length);
  const selected = $derived(visible.find((item) => key(item) === selection) ?? visible[0]);
  const locked = $derived(loading || !!action || busy || !status?.isRepo || !!error);
  const canCommit = $derived(
    !locked && !!stagedCount && !!message.trim() && !status?.conflicts?.length,
  );

  function key(item: GitFileStatus) {
    return `${item.staged}:${item.path}`;
  }

  async function refresh() {
    const id = sessionId;
    const token = ++request;
    if (!id) return;
    loading = true;
    error = '';
    try {
      const { data } = await requestSessionJson<{ data: Status }>(id, '/api/git/status');
      if (token !== request || id !== sessionId) return;
      status = data;
      refreshCount++;
    } catch (cause) {
      if (token === request && id === sessionId)
        error = cause instanceof Error ? cause.message : 'Could not load changes.';
    } finally {
      if (token === request && id === sessionId) loading = false;
    }
  }

  $effect(() => {
    const id = owner;
    status = null;
    selection = filter = message = action = error = '';
    loading = false;
    if (id) untrack(() => void refresh());
    return () => {
      epoch++;
      request++;
    };
  });
  $effect(() => {
    // Terminal and side-chat edits can change the checkout without changing
    // this chat's revision. Re-read it on return, preserving the commit draft.
    void revision;
    if (!active || busy) return;
    untrack(() => {
      if (status && !action) void refresh();
    });
  });
  onMount(() => {
    const changed = (event: Event) => {
      if (active && (event as CustomEvent).detail?.sessionId === sessionId && !action) void refresh();
    };
    window.addEventListener('kory:git-changed', changed);
    return () => window.removeEventListener('kory:git-changed', changed);
  });

  $effect(() => {
    const id = sessionId;
    const item = selected;
    const version = refreshCount;
    diff = content = null;
    previewError = '';
    if (!id || !item || !version) return;
    const controller = new AbortController();
    const path = encodeURIComponent(item.path);
    const untracked = item.status === 'untracked';
    const route = untracked ? `file?path=${path}` : `diff?file=${path}&staged=${item.staged}`;
    const { signal } = controller;
    void requestSessionJson<{ data: { diff?: string; content?: string } }>(
      id,
      '/api/git/' + route,
      { signal },
    )
      .then(({ data }) => {
        if (signal.aborted) return;
        if (untracked) {
          const text = data.content ?? '';
          if (text.includes('\0')) previewError = 'Binary file. No text preview available.';
          else if (!text) previewError = 'Empty file.';
          else content = text;
        } else diff = data.diff ?? '';
      })
      .catch((cause) => {
        if (!signal.aborted)
          previewError = cause instanceof Error ? cause.message : 'Could not load this file.';
      });
    return () => controller.abort();
  });

  async function afterChange() {
    const generation = epoch;
    window.dispatchEvent(new CustomEvent('kory:git-changed', { detail: { sessionId } }));
    await refresh();
    if (generation === epoch) action = '';
  }

  function hunkListener() {
    const generation = epoch;
    return (pending: boolean) => {
      if (generation !== epoch) return;
      if (pending) action = 'hunk';
      else void afterChange();
    };
  }

  async function mutate(operation: 'stage' | 'commit', body: object) {
    if (locked || (operation === 'commit' && !canCommit)) return;
    const id = sessionId;
    const generation = epoch;
    action = operation;
    try {
      await requestSessionJson(id, '/api/git/' + operation, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      if (generation !== epoch || id !== sessionId) return;
      if (operation === 'commit') message = '';
      void gitStore.refreshStatus();
      await afterChange();
    } catch (cause) {
      if (generation !== epoch || id !== sessionId) return;
      error = cause instanceof Error ? cause.message : 'Git action failed.';
      action = '';
    }
  }
</script>

<section class="changes" aria-label="Git changes">
  <header>
    <GitBranch size={15} />
    <strong title={status?.branch}>{status?.branch || 'Git'}</strong>
    {#if status?.ahead}<span title="Commits ahead">↑ {status.ahead}</span>{/if}
    {#if status?.behind}<span title="Commits behind">↓ {status.behind}</span>{/if}
    {#if status?.isRepo}<span data-testid="workspace-changed-file-count">{changedFileCount} changed {changedFileCount === 1 ? 'file' : 'files'}</span>{/if}
    {#if files.length}
      <span class="added">+{files.reduce((n, item) => n + (item.additions ?? 0), 0)}</span>
      <span class="deleted">−{files.reduce((n, item) => n + (item.deletions ?? 0), 0)}</span>
    {/if}
    <button
      type="button"
      aria-label="Refresh changes"
      title="Refresh changes"
      disabled={loading || !!action}
      onclick={refresh}><RefreshCw size={14} /></button
    >
  </header>
  <nav class="changes-sections" aria-label="Changes views">
    <button type="button" aria-pressed={section === 'files'} onclick={() => onSection('files')}>Files</button>
    <button type="button" aria-pressed={section === 'pull-request'} onclick={() => onSection('pull-request')}>Pull request</button>
  </nav>
  {#if section === 'pull-request'}
    {#if active}<div class="pr-content"><PullRequestPanel {sessionId} branch={status?.branch ?? ''} /></div>{/if}
  {:else}
  {#if error}<p role="alert">{error}</p>{/if}
  {#if !sessionId}<p class="empty">Open a chat to review changes.</p>
  {:else if !status}
    {#if loading}<p class="empty">Loading changes…</p>{/if}
  {:else if !status.isRepo}<p class="empty">This workspace is not a Git repository.</p>
  {:else if !files.length}<p class="empty"><CheckCircle2 size={18} /> Working tree clean</p>
  {:else}
    {#if busy}<p role="status">Git actions paused during active work.</p>
    {:else if status.conflicts?.length}<p role="status">
        Resolve conflicts before committing.
      </p>{/if}
    <div class="review">
      <aside aria-label="Changed files">
        <label
          ><Search size={14} /><input
            type="search"
            aria-label="Filter files"
            placeholder="Filter files"
            bind:value={filter}
          /></label
        >
        <div class="files">
          {#each groups as group}
            {#if group.items.length}
              <div class="group">
                <b>{group.staged ? 'Staged' : 'Changes'} · {group.items.length}</b>
                {#if !filter.trim()}<button
                    type="button"
                    disabled={locked}
                    onclick={() => mutate('stage', { file: '.', unstage: group.staged })}
                    >{group.staged ? 'Unstage all' : 'Stage all'}</button
                  >{/if}
              </div>
              {#each group.items as item (key(item))}
                {@const slash = item.path.lastIndexOf('/')}
                <div class="row" class:active={selected === item}>
                  <button
                    type="button"
                    class="file"
                    title={item.path}
                    aria-label={`View diff for ${item.path}${item.staged ? ' (staged)' : ''}`}
                    aria-pressed={selected === item}
                    onclick={() => (selection = key(item))}
                  >
                    <span class={item.status}
                      >{status.conflicts?.includes(item.path)
                        ? '!'
                        : item.status === 'untracked'
                          ? '?'
                          : item.status[0].toUpperCase()}</span
                    >
                    <span class="path"
                      ><strong>{item.path.slice(slash + 1)}</strong>{#if slash >= 0}<small
                          >{item.path.slice(0, slash)}</small
                        >{/if}</span
                    >
                    {#if item.additions}<span class="added">+{item.additions}</span>{/if}
                    {#if item.deletions}<span class="deleted">−{item.deletions}</span>{/if}
                  </button>
                  <button
                    type="button"
                    disabled={locked}
                    aria-label={`${item.staged ? 'Unstage' : 'Stage'} ${item.path}`}
                    onclick={() => mutate('stage', { file: item.path, unstage: item.staged })}
                    >{#if item.staged}<Minus size={14} />{:else}<Plus size={14} />{/if}</button
                  >
                </div>
              {/each}
            {/if}
          {/each}
          {#if !visible.length}<p class="empty">No matching files</p>{/if}
        </div>
      </aside>
      <div class="preview">
        {#if previewError}<p class="empty">{previewError}</p>
        {:else if selected}
          {#key JSON.stringify([sessionId, key(selected)])}
            <DiffEditor
              embedded={{
                sessionId,
                file: selected.path,
                staged: selected.staged,
                diff,
                content,
                locked,
                revision: refreshCount,
                onMutation: hunkListener(),
              }}
            />
          {/key}
        {/if}
      </div>
    </div>
    <form
      onsubmit={(event) => {
        event.preventDefault();
        void mutate('commit', { message: message.trim() });
      }}
    >
      <input
        aria-label="Commit message"
        placeholder="Commit message"
        maxlength="10000"
        disabled={action === 'commit'}
        bind:value={message}
      />
      <button type="submit" disabled={!canCommit}
        ><GitCommitHorizontal size={15} />{action === 'commit'
          ? 'Committing…'
          : `Commit staged (${stagedCount})`}</button
      >
    </form>
  {/if}
  {/if}
</section>

<style>
  .changes-sections { display: flex; gap: 6px; padding: 5px 8px; border-bottom: 1px solid var(--color-border); }
  .changes-sections button[aria-pressed="true"] { color: var(--color-accent); }
  .pr-content { flex: 1; min-height: 0; overflow: hidden; }

  .changes {
    container-type: inline-size;
    display: flex;
    flex-direction: column;
    height: 100%;
    min-width: 0;
    min-height: 0;
    overflow: auto;
    color: var(--color-text-secondary);
    background: var(--color-surface-0);
    font-size: var(--text-xs);
  }
  header,
  form,
  label,
  button,
  .row,
  .group,
  .empty {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  header,
  form {
    flex: none;
    padding: 8px 12px;
    background: var(--color-surface-1);
  }
  header {
    border-bottom: 1px solid var(--color-border);
  }
  header strong,
  .file,
  .path,
  input {
    flex: 1;
    min-width: 0;
  }
  strong,
  small {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  strong {
    color: var(--color-text-primary);
    font-weight: var(--font-medium);
  }
  small {
    color: var(--color-text-muted);
    font-size: 0.94em;
  }
  button {
    padding: 5px;
    border-radius: var(--radius-md);
    cursor: pointer;
    white-space: nowrap;
  }
  button:hover:not(:disabled),
  .row:hover {
    background: var(--color-surface-3);
  }
  button:disabled {
    opacity: 0.45;
    cursor: default;
  }
  button:focus-visible,
  label:focus-within,
  form input:focus {
    outline: 2px solid var(--color-accent);
    outline-offset: -2px;
  }
  .review {
    display: grid;
    flex: 1;
    min-height: 180px;
    grid-template-columns: clamp(245px, 30%, 380px) minmax(0, 1fr);
    grid-template-rows: minmax(0, 1fr);
  }
  aside {
    display: flex;
    flex-direction: column;
    border-right: 1px solid var(--color-border);
    background: var(--color-surface-1);
  }
  aside,
  .preview {
    min-width: 0;
    min-height: 0;
    overflow: hidden;
  }
  label,
  form input {
    padding: 6px 9px;
    background: var(--color-surface-0);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-md);
  }
  label {
    margin: 8px;
  }
  label input {
    outline: none;
  }
  .files {
    overflow: auto;
    padding: 0 6px 6px;
  }
  .group {
    justify-content: space-between;
    padding: 4px 6px;
    position: sticky;
    top: 0;
    background: var(--color-surface-1);
  }
  .group button {
    color: var(--color-accent);
  }
  .row {
    border-radius: var(--radius-md);
    padding: 0 4px;
  }
  .row.active {
    background: color-mix(in srgb, var(--color-accent) 13%, transparent);
    box-shadow: inset 2px 0 var(--color-accent);
  }
  .file {
    text-align: left;
  }
  .file:hover:not(:disabled) {
    background: transparent;
  }
  .file > span:first-child,
  .added,
  .deleted {
    font-family: var(--font-mono);
  }
  .file > span:first-child {
    width: 1em;
  }
  .added,
  .untracked {
    color: var(--color-success);
  }
  .deleted,
  [role='alert'] {
    color: var(--color-error);
  }
  .modified,
  [role='status'] {
    color: var(--color-warning);
  }
  p {
    padding: 8px 12px;
    overflow-wrap: anywhere;
  }
  p[role] {
    max-height: 25%;
    overflow: auto;
  }
  .empty {
    justify-content: center;
    height: 100%;
    color: var(--color-text-muted);
  }
  form {
    border-top: 1px solid var(--color-border);
  }
  form button[type='submit'] {
    padding: 7px 10px;
    background: var(--color-accent);
    color: var(--color-on-accent);
  }
  @container (max-width:680px) {
    .review {
      grid-template-columns: minmax(0, 1fr);
      grid-template-rows: 38% minmax(0, 1fr);
      min-height: 320px;
    }
    aside {
      border-right: 0;
      border-bottom: 1px solid var(--color-border);
    }
  }
  @container (max-width:340px) {
    form {
      flex-direction: column;
      align-items: stretch;
    }
    form button {
      justify-content: center;
    }
    header {
      gap: 4px;
    }
  }
</style>
