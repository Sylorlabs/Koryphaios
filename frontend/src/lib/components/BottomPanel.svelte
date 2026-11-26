<script lang="ts">
  import X from 'lucide-svelte/icons/x';
  import { bottomPanelStore, type BottomPanelView } from '$lib/stores/bottom-panel.svelte';
  import { shortcutStore } from '$lib/stores/shortcuts.svelte';
  import { pullRequestStore } from '$lib/stores/review-loop.svelte';
  import { formatChord } from '$lib/utils/platform';
  import TerminalPanel from './terminal/TerminalPanel.svelte';
  import PullRequestPanel from './PullRequestPanel.svelte';

  let { sessionId, hasProjectFolder = false }: { sessionId: string; hasProjectFolder?: boolean } = $props();

  const toggleLabel = $derived(formatChord(...shortcutStore.keys('toggle_terminal')));
  const prActionable = $derived(pullRequestStore.actionableCount(sessionId));

  let dragStart: { y: number; height: number } | null = null;

  function onPointerDown(event: PointerEvent): void {
    if (event.button !== 0) return;
    dragStart = { y: event.clientY, height: bottomPanelStore.height };
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
    event.preventDefault();
  }

  function onPointerMove(event: PointerEvent): void {
    if (!dragStart) return;
    bottomPanelStore.setHeight(dragStart.height + (dragStart.y - event.clientY), window.innerHeight);
  }

  function onPointerUp(event: PointerEvent): void {
    if (!dragStart) return;
    dragStart = null;
    (event.currentTarget as HTMLElement).releasePointerCapture?.(event.pointerId);
    bottomPanelStore.commitHeight();
  }

  function onHandleKey(event: KeyboardEvent): void {
    const step = event.shiftKey ? 64 : 16;
    if (event.key === 'ArrowUp') bottomPanelStore.setHeight(bottomPanelStore.height + step, window.innerHeight);
    else if (event.key === 'ArrowDown') bottomPanelStore.setHeight(bottomPanelStore.height - step, window.innerHeight);
    else return;
    event.preventDefault();
    bottomPanelStore.commitHeight();
  }

  const tabs: { id: BottomPanelView; label: string }[] = [
    { id: 'terminal', label: 'Terminal' },
    { id: 'pull_request', label: 'Pull request' },
  ];
</script>

<section
  class="bottom-panel"
  style="height: {bottomPanelStore.height}px;"
  aria-label="Bottom panel"
  data-testid="bottom-panel"
>
  <!-- A focusable separator is the ARIA splitter pattern (arrow keys resize). -->
  <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
  <div
    class="resize-handle"
    role="separator"
    aria-orientation="horizontal"
    aria-label="Resize panel"
    aria-valuenow={bottomPanelStore.height}
    tabindex="0"
    onpointerdown={onPointerDown}
    onpointermove={onPointerMove}
    onpointerup={onPointerUp}
    onpointercancel={onPointerUp}
    onkeydown={onHandleKey}
  ></div>
  <header class="panel-header">
    <div class="view-tabs" role="tablist" aria-label="Panel views">
      {#each tabs as tab (tab.id)}
        <button
          type="button"
          role="tab"
          class="view-tab"
          class:active={bottomPanelStore.view === tab.id}
          aria-selected={bottomPanelStore.view === tab.id}
          onclick={() => bottomPanelStore.setView(tab.id)}
        >
          {tab.label}
          {#if tab.id === 'pull_request' && prActionable > 0}
            <span class="badge" aria-label={`${prActionable} items need attention`}>{prActionable}</span>
          {/if}
        </button>
      {/each}
    </div>
    <button
      type="button"
      class="icon-button"
      aria-label="Hide panel"
      title={toggleLabel ? `Hide panel (${toggleLabel})` : 'Hide panel'}
      onclick={() => bottomPanelStore.hide()}
    >
      <X size={13} />
    </button>
  </header>
  <div class="panel-body">
    {#if bottomPanelStore.view === 'terminal'}
      <TerminalPanel {sessionId} {hasProjectFolder} />
    {:else}
      <PullRequestPanel {sessionId} />
    {/if}
  </div>
</section>

<style>
  .bottom-panel {
    position: relative;
    display: flex;
    flex-direction: column;
    flex-shrink: 0;
    min-height: 0;
    border-top: 1px solid var(--color-border);
    background: var(--color-surface-0);
  }

  .resize-handle {
    position: absolute;
    top: -3px;
    left: 0;
    right: 0;
    height: 6px;
    cursor: row-resize;
    z-index: 2;
  }

  .resize-handle:hover,
  .resize-handle:focus-visible {
    background: color-mix(in srgb, var(--color-accent) 40%, transparent);
    outline: none;
  }

  .panel-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 6px;
    min-height: 28px;
    background: var(--color-surface-1);
    border-bottom: 1px solid var(--color-border);
  }

  .view-tabs {
    display: flex;
    gap: 2px;
  }

  .view-tab {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 4px 8px;
    border: 0;
    border-bottom: 2px solid transparent;
    background: transparent;
    color: var(--color-text-muted);
    font-size: var(--text-xs, 11px);
    cursor: pointer;
  }

  .view-tab.active {
    color: var(--color-text-primary);
    border-bottom-color: var(--color-accent);
  }

  .badge {
    min-width: 16px;
    padding: 0 4px;
    border-radius: 999px;
    font-size: 10px;
    background: var(--color-error-bg);
    color: var(--color-error);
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

  .icon-button:hover {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }

  .panel-body {
    flex: 1;
    min-height: 0;
  }
</style>
