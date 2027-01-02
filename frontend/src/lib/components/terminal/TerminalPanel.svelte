<script lang="ts">
  import Plus from 'lucide-svelte/icons/plus';
  import X from 'lucide-svelte/icons/x';
  import Copy from 'lucide-svelte/icons/copy';
  import ClipboardPaste from 'lucide-svelte/icons/clipboard-paste';
  import Eraser from 'lucide-svelte/icons/eraser';
  import Search from 'lucide-svelte/icons/search';
  import ChevronUp from 'lucide-svelte/icons/chevron-up';
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import SquareTerminal from 'lucide-svelte/icons/square-terminal';
  import { TERMINAL_MAX_PER_CHAT } from '@koryphaios/shared';
  import { onDestroy, tick, untrack, type Component } from 'svelte';
  import { terminalStore } from '$lib/stores/integrated-terminal.svelte';
  import { formatShortcut } from '$lib/utils/platform';
  import TerminalViewDefault from './TerminalView.svelte';

  let {
    sessionId,
    hasProjectFolder = false,
    View = TerminalViewDefault,
  }: {
    sessionId: string;
    /** The chat runs in its own checkout, so a project-folder shell is a different place. */
    hasProjectFolder?: boolean;
    /** Injection seam for tests (xterm needs a real canvas). */
    View?: Component<any>;
  } = $props();

  type ViewHandle = {
    copySelection(): boolean;
    paste(): void;
    clear(): void;
    focus(): void;
    findNext(query: string): boolean;
    findPrevious(query: string): boolean;
    clearSearch(): void;
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- bound component instances
  const views: Record<string, any> = $state({});
  let renaming = $state<string | null>(null);
  let renameValue = $state('');
  let searchOpen = $state(false);
  let searchQuery = $state('');
  let searchMiss = $state(false);
  let openingFreebuff = $state(false);
  let destroyed = false;
  onDestroy(() => { destroyed = true; });


  const terminals = $derived(terminalStore.terminals(sessionId));
  const activeId = $derived(terminalStore.activeTerminalId(sessionId));
  const error = $derived(terminalStore.error(sessionId));
  const canCreate = $derived(terminalStore.canCreate(sessionId));
  const activeView = $derived<ViewHandle | undefined>(activeId ? views[activeId] : undefined);

  $effect(() => {
    const id = sessionId;
    untrack(() => {
      void (async () => {
        const list = await terminalStore.load(id);
        // Opening the panel on a chat with no shell starts one.
        if (list.length === 0 && !terminalStore.error(id)) await terminalStore.create(id);
      })();
    });
  });

  function startRename(id: string, current: string): void {
    renaming = id;
    renameValue = current;
  }

  function commitRename(): void {
    if (renaming) terminalStore.rename(sessionId, renaming, renameValue);
    renaming = null;
  }

  function onRenameKey(event: KeyboardEvent): void {
    if (event.key === 'Enter') {
      event.preventDefault();
      commitRename();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      renaming = null;
    }
  }

  function onTabKey(event: KeyboardEvent, index: number): void {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const next = terminals[(index + (event.key === 'ArrowRight' ? 1 : -1) + terminals.length) % terminals.length];
    if (next) terminalStore.setActive(sessionId, next.id);
  }

  function find(direction: 'next' | 'previous'): void {
    if (!activeView || !searchQuery) return;
    const found =
      direction === 'next' ? activeView.findNext(searchQuery) : activeView.findPrevious(searchQuery);
    searchMiss = !found;
  }

  function onSearchKey(event: KeyboardEvent): void {
    if (event.key === 'Enter') {
      event.preventDefault();
      find(event.shiftKey ? 'previous' : 'next');
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      searchOpen = false;
      activeView?.clearSearch();
      activeView?.focus();
    }
  }

  const activeTerminal = $derived(terminals.find((terminal) => terminal.id === activeId));
  $effect(() => {
    const owner = sessionId;
    const terminal = activeTerminal;
    if (terminal?.status !== 'exited' || terminal.preset !== 'manual-freebuff' || terminalStore.isCreating(owner)) return;
    untrack(() => {
      if (terminalStore.takeManualExitReturn(owner, terminal.id)) {
        const existing = terminalStore.terminals(owner).find((entry) => entry.scope === 'project' && !entry.preset && entry.status === 'running');
        if (existing) terminalStore.setActive(owner, existing.id);
        else void terminalStore.create(owner, { scope: 'project' });
      }
    });
  });

  async function openManualFreebuff(): Promise<void> {
    if (openingFreebuff || !canCreate) return;
    const owner = sessionId;
    openingFreebuff = true;
    try {
      const terminal = await terminalStore.create(owner, { scope: 'project', preset: 'manual-freebuff' });
      if (!terminal || destroyed || sessionId !== owner) return;
      await tick();
      if (!destroyed && sessionId === owner && terminalStore.activeTerminalId(owner) === terminal.id) {
        views[terminal.id]?.focus();
      }
    } finally {
      openingFreebuff = false;
    }
  }

  async function closeTerminal(id: string): Promise<void> {
    await terminalStore.close(sessionId, id);
    if (terminalStore.terminals(sessionId).length === 0) searchOpen = false;
  }
</script>

<div class="terminal-panel" data-testid="terminal-panel">
  <div class="terminal-toolbar">
    <div class="terminal-tabs" role="tablist" aria-label="Terminals">
      {#each terminals as terminal, index (terminal.id)}
        {@const name = terminalStore.displayName(terminal)}
        <div class="terminal-tab" class:active={terminal.id === activeId} class:exited={terminal.status === 'exited'}>
          {#if renaming === terminal.id}
            <!-- svelte-ignore a11y_autofocus -->
            <input
              class="rename-input"
              aria-label="Terminal name"
              maxlength="60"
              bind:value={renameValue}
              onkeydown={onRenameKey}
              onblur={commitRename}
              autofocus
            />
          {:else}
            <button
              type="button"
              role="tab"
              class="tab-label"
              aria-selected={terminal.id === activeId}
              tabindex={terminal.id === activeId ? 0 : -1}
              title={`${name} · ${terminal.cwd}${terminal.status === 'exited' ? ' · exited' : ''}. Double-click to rename.`}
              onclick={() => terminalStore.setActive(sessionId, terminal.id)}
              ondblclick={() => startRename(terminal.id, name)}
              onkeydown={(event) => {
                if (event.key === 'F2') startRename(terminal.id, name);
                else onTabKey(event, index);
              }}
            >
              <SquareTerminal size={12} aria-hidden="true" />
              <span class="tab-name">{name}</span>
              {#if terminal.scope === 'project'}<span class="tab-scope">project</span>{/if}
              {#if terminal.status === 'exited'}<span class="tab-scope">exited</span>{/if}
            </button>
          {/if}
          <button
            type="button"
            class="icon-button"
            aria-label={`Close ${name}`}
            title={`Close ${name}`}
            onclick={() => void closeTerminal(terminal.id)}
          >
            <X size={12} />
          </button>
        </div>
      {/each}
      <button
        type="button"
        class="icon-button"
        aria-label="New terminal"
        title={canCreate ? 'New terminal in this chat’s checkout' : `A chat can have at most ${TERMINAL_MAX_PER_CHAT} terminals`}
        disabled={!canCreate}
        onclick={() => void terminalStore.create(sessionId)}
      >
        <Plus size={13} />
      </button>
      <button
        type="button"
        class="text-button"
        title="Launch installed Freebuff in a visible project terminal"
        disabled={!canCreate || openingFreebuff}
        onclick={() => void openManualFreebuff()}>Freebuff terminal</button
      >
      {#if hasProjectFolder}
        <button
          type="button"
          class="text-button"
          title="New terminal in the project folder (the shared checkout)"
          disabled={!canCreate}
          onclick={() => void terminalStore.create(sessionId, { scope: 'project' })}>Project shell</button
        >
      {/if}
    </div>

    <div class="terminal-actions">
      {#if searchOpen}
        <!-- svelte-ignore a11y_autofocus -->
        <input
          class="search-input"
          class:miss={searchMiss}
          type="search"
          placeholder="Find"
          aria-label="Find in terminal"
          bind:value={searchQuery}
          oninput={() => (searchMiss = false)}
          onkeydown={onSearchKey}
          autofocus
        />
        <button type="button" class="icon-button" aria-label="Previous match" title="Previous match" onclick={() => find('previous')}>
          <ChevronUp size={13} />
        </button>
        <button type="button" class="icon-button" aria-label="Next match" title="Next match" onclick={() => find('next')}>
          <ChevronDown size={13} />
        </button>
      {/if}
      <button
        type="button"
        class="icon-button"
        aria-label="Find in terminal"
        aria-pressed={searchOpen}
        title="Find in terminal"
        disabled={!activeView}
        onclick={() => {
          searchOpen = !searchOpen;
          if (!searchOpen) activeView?.clearSearch();
        }}
      >
        <Search size={13} />
      </button>
      <button
        type="button"
        class="icon-button"
        aria-label="Copy selection"
        title={`Copy selection (${formatShortcut('Mod+Shift+C')})`}
        disabled={!activeView}
        onclick={() => activeView?.copySelection()}
      >
        <Copy size={13} />
      </button>
      <button
        type="button"
        class="icon-button"
        aria-label="Paste"
        title={`Paste (${formatShortcut('Mod+Shift+V')})`}
        disabled={!activeView}
        onclick={() => activeView?.paste()}
      >
        <ClipboardPaste size={13} />
      </button>
      <button
        type="button"
        class="icon-button"
        aria-label="Clear terminal"
        title="Clear terminal"
        disabled={!activeView}
        onclick={() => activeView?.clear()}
      >
        <Eraser size={13} />
      </button>
    </div>
  </div>

  {#if error}
    <p class="panel-error" role="alert">
      {error}
      <button type="button" class="text-button" onclick={() => terminalStore.clearError(sessionId)}>Dismiss</button>
    </p>
  {/if}

  {#if activeTerminal?.preset === 'manual-freebuff'}
    <p class="manual-cli-notice" role="status">
      Native interactive terminal, not a managed agent. The CLI uses its own login and normal user-shell permissions.
      {#if activeTerminal.status === 'exited'}Freebuff exited. Its output is retained in this tab.{/if}
    </p>
  {/if}

  <div class="terminal-body">
    {#each terminals as terminal (terminal.id)}
      <View
        bind:this={views[terminal.id]}
        {sessionId}
        terminalId={terminal.id}
        visible={terminal.id === activeId}
        exited={terminal.status === 'exited'}
      />
    {:else}
      <div class="terminal-empty">
        {#if terminalStore.isLoading(sessionId) || terminalStore.isCreating(sessionId)}
          Starting a terminal…
        {:else}
          <button type="button" class="text-button" disabled={!canCreate} onclick={() => void terminalStore.create(sessionId)}>
            Open a terminal
          </button>
        {/if}
      </div>
    {/each}
  </div>
</div>

<style>
  .manual-cli-notice {
    margin: 0;
    padding: 5px 8px;
    font-size: var(--text-xs, 11px);
    color: var(--color-text-secondary);
    border-bottom: 1px solid var(--color-border);
  }
  .terminal-panel {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    background: var(--color-surface-0);
  }

  .terminal-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 2px 6px;
    border-bottom: 1px solid var(--color-border);
    background: var(--color-surface-1);
    min-height: 30px;
  }

  .terminal-tabs {
    display: flex;
    align-items: center;
    gap: 2px;
    min-width: 0;
    overflow-x: auto;
  }

  .terminal-tab {
    display: flex;
    align-items: center;
    border-radius: 6px;
    color: var(--color-text-secondary);
  }

  .terminal-tab.active {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }

  .terminal-tab.exited .tab-name {
    color: var(--color-text-muted);
  }

  .tab-label {
    display: flex;
    align-items: center;
    gap: 5px;
    padding: 3px 6px;
    font-size: var(--text-xs, 11px);
    background: transparent;
    border: 0;
    color: inherit;
    cursor: pointer;
    white-space: nowrap;
  }

  .tab-name {
    max-width: 160px;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .tab-scope {
    font-size: 10px;
    color: var(--color-text-muted);
  }

  .rename-input,
  .search-input {
    font-size: var(--text-xs, 11px);
    padding: 2px 6px;
    width: 140px;
    border-radius: 5px;
    border: 1px solid var(--color-border);
    background: var(--color-surface-0);
    color: var(--color-text-primary);
  }

  .search-input.miss {
    border-color: var(--color-error);
  }

  .terminal-actions {
    display: flex;
    align-items: center;
    gap: 2px;
    flex-shrink: 0;
  }

  .icon-button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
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

  .icon-button:disabled,
  .text-button:disabled {
    opacity: 0.45;
    cursor: default;
  }

  .text-button {
    border: 0;
    background: transparent;
    color: var(--color-accent);
    font-size: var(--text-xs, 11px);
    cursor: pointer;
    padding: 3px 6px;
  }

  .panel-error {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0;
    padding: 4px 10px;
    font-size: var(--text-xs, 11px);
    color: var(--color-error);
    background: var(--color-error-bg);
  }

  .terminal-body {
    position: relative;
    flex: 1;
    min-height: 0;
  }

  .terminal-empty {
    display: flex;
    align-items: center;
    justify-content: center;
    height: 100%;
    font-size: var(--text-xs, 11px);
    color: var(--color-text-muted);
  }
</style>
