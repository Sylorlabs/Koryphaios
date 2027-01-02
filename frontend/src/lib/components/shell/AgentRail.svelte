<script lang="ts">
  import { tick, type Snippet } from 'svelte';
  import { prefersReducedMotion } from 'svelte/motion';
  import MessageCircle from 'lucide-svelte/icons/message-circle';
  import ChevronRight from 'lucide-svelte/icons/chevron-right';
  import PanelRightClose from 'lucide-svelte/icons/panel-right-close';
  import Maximize2 from 'lucide-svelte/icons/maximize-2';
  import Minimize2 from 'lucide-svelte/icons/minimize-2';
  import X from 'lucide-svelte/icons/x';
  import WorkerCard from '$lib/components/WorkerCard.svelte';
  import AgentActivity from './AgentActivity.svelte';
  import WorkspaceAdd, { tabIcon } from './WorkspaceAdd.svelte';
  import type { WorkspaceTabs } from './workspace-tabs.svelte';
  import type { AgentRailState } from './useAgentRail.svelte';
  import { isPublicPreview } from '$lib/demo-flags';

  let {
    rail,
    visible = false,
    forceHidden = false,
    workspace,
    title = 'Main chat',
    actions,
    notesEnabled = false,
    compact = false,
    menuOpen = $bindable(false),
  }: {
    rail: AgentRailState;
    visible?: boolean;
    forceHidden?: boolean;
    workspace?: WorkspaceTabs;
    title?: string;
    actions?: Snippet;
    notesEnabled?: boolean;
    compact?: boolean;
    menuOpen?: boolean;
  } = $props();

  const desktop = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
  const hasAgents = $derived(
    !isPublicPreview && (rail.activityAgents ?? rail.sessionAgentChats).length > 0 && !forceHidden,
  );
  const agents = $derived(
    isPublicPreview ? [] : rail.sessionAgentChats.filter(
      (agent) =>
        (!forceHidden &&
          (!['done', 'idle'].includes(agent.status) ||
            rail.attachedAgentIds?.has(agent.identity.id))) ||
        agent.identity.id === rail.selectedAgentId,
    ),
  );
  const mainSelected = $derived((isPublicPreview || !rail.selectedAgentId) && !workspace?.selected);
  const showTabs = $derived(!!workspace || agents.length > 0);
  let strip = $state<HTMLDivElement>();
  let draggedView = $state('');
  let draggedOwner = $state('');
  let renameView = $state('');
  let renameOwner = $state('');
  let renameValue = $state('');
  let renameInput = $state<HTMLInputElement>();
  function startRename(id: string, title: string) {
    const owner = workspace?.ownerId;
    if (!owner || !workspace?.tabs.some((tab) => tab.id === id)) return;
    renameOwner = owner;
    renameView = id;
    renameValue = title;
    void tick().then(() => { renameInput?.focus(); renameInput?.select(); });
  }
  function finishRename() {
    if (renameView && renameOwner && workspace?.ownerId === renameOwner) workspace.renameUser(renameView, renameValue);
    renameView = ''; renameOwner = '';
  }
  function startDrag(event: DragEvent, id: string) {
    if (!event.dataTransfer || !workspace?.ownerId || !workspace.tabs.some((tab) => tab.id === id)) return;
    draggedOwner = workspace.ownerId;
    draggedView = id;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('application/x-kory-workspace-tab', id);
  }
  function dragOver(event: DragEvent) {
    if (!draggedView || !draggedOwner || workspace?.ownerId !== draggedOwner || !event.dataTransfer?.types.includes('application/x-kory-workspace-tab')) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  }
  function dropView(event: DragEvent, target: string) {
    if (!draggedView || !draggedOwner || workspace?.ownerId !== draggedOwner || event.dataTransfer?.getData('application/x-kory-workspace-tab') !== draggedView) return;
    event.preventDefault();
    const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect();
    workspace?.reorder(draggedView, target, event.clientX > bounds.left + bounds.width / 2);
    draggedView = ''; draggedOwner = '';
  }
  $effect(() => {
    if (renameView && (workspace?.ownerId !== renameOwner || !workspace?.tabs.some((tab) => tab.id === renameView))) { renameView = ''; renameOwner = ''; }
    if (draggedView && (workspace?.ownerId !== draggedOwner || !workspace?.tabs.some((tab) => tab.id === draggedView))) { draggedView = ''; draggedOwner = ''; }
  });
  let moreLeft = $state(false);
  let moreRight = $state(false);
  function syncOverflow() {
    if (!strip) return;
    moreLeft = strip.scrollLeft > 1;
    moreRight = strip.scrollWidth - strip.clientWidth - strip.scrollLeft > 1;
  }
  function scrollByPage(direction: number) {
    if (strip)
      strip.scrollBy({
        left: strip.clientWidth * 0.8 * direction,
        behavior: prefersReducedMotion.current ? 'auto' : 'smooth',
      });
  }
  function revealSelected() {
    if (!strip) return;
    const selected = strip.querySelector<HTMLElement>('[aria-selected="true"]');
    if (selected) {
      const bounds = strip.getBoundingClientRect();
      const tab = (selected.closest('.tool-tab') ?? selected).getBoundingClientRect();
      if (tab.left < bounds.left) strip.scrollLeft += tab.left - bounds.left;
      else if (tab.right > bounds.right) strip.scrollLeft += tab.right - bounds.right;
    }
    syncOverflow();
  }
  $effect(() => {
    void rail.selectedAgentId;
    void workspace?.selected?.id;
    void agents.length;
    void workspace?.tabs.length;
    const el = strip;
    if (!el) return;
    // The first reveal can insert an overflow arrow, reducing the space
    // available to tabs. Recheck once after Svelte commits that change.
    const fitSelection = () => {
      revealSelected();
      void tick().then(() => {
        if (strip === el) revealSelected();
      });
    };
    void tick().then(fitSelection);
    if (typeof ResizeObserver === 'undefined') return;
    const bar = el.parentElement;
    const observer = new ResizeObserver((entries) => {
      // Ignore a strip-only resize caused by the arrows during manual scrolling.
      if (entries.some((entry) => entry.target !== el)) fitSelection();
      else syncOverflow();
    });
    if (bar) observer.observe(bar);
    observer.observe(el);
    for (const tab of el.querySelectorAll('[role="tab"]')) observer.observe(tab);
    return () => observer.disconnect();
  });

  async function closeFocused(tab: HTMLElement) {
    if (tab.dataset.segId) {
      if (!isPublicPreview) await rail.closeAgent(tab.dataset.segId);
    }
    else if (tab.dataset.viewId) workspace?.close(tab.dataset.viewId);
    await tick();
    strip?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
  }

  function onStripKeydown(event: KeyboardEvent) {
    const tabs = [...(strip?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])];
    const index = tabs.indexOf(document.activeElement as HTMLElement);
    if (index < 0) return;
    if (event.key === 'Delete' || event.key === 'Backspace') {
      if (!index) return;
      event.preventDefault();
      void closeFocused(tabs[index]);
      return;
    }
    if (!['Home', 'End', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
    event.preventDefault();
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? tabs.length - 1
          : (index + (event.key === 'ArrowLeft' ? -1 : 1) + tabs.length) % tabs.length;
    tabs[next]?.focus();
  }
</script>

{#if workspace || (hasAgents && (visible || agents.length))}
  <div class="workspace-bar" aria-label="Activity">
    {#if showTabs}
      {#if moreLeft}
        <button
          type="button"
          class="action previous"
          onclick={() => scrollByPage(-1)}
          aria-label="Earlier tabs"><ChevronRight size={14} /></button
        >
      {/if}
      <div
        class="agent-strip"
        role="tablist"
        tabindex="-1"
        aria-label="Workspace tabs"
        data-testid="active-agent-tabs"
        bind:this={strip}
        onkeydown={onStripKeydown}
        onscroll={syncOverflow}
      >
        <button
          type="button"
          class="main-tab"
          class:selected={mainSelected}
          data-seg-main
          role="tab"
          aria-selected={mainSelected}
          tabindex={mainSelected ? 0 : -1}
          onclick={() => (workspace ? workspace.main() : rail.clearSelection())}
          {title}
          aria-label="Main chat"
        >
          <MessageCircle size={14} strokeWidth={1.7} /><span class="tab-title">{title}</span>
        </button>
        {#each agents as agent, i (agent.identity.id)}
          <div class="worker">
            {#if i === 0}<span class="seg-divider" aria-hidden="true"
                ><ChevronRight size={13} /></span
              >{/if}
            <WorkerCard
              {agent}
              status={agent.status}
              selected={rail.selectedAgentId === agent.identity.id}
              closing={rail.closingAgentIds.has(agent.identity.id)}
              tabindex={rail.selectedAgentId === agent.identity.id ? 0 : -1}
              onSelect={() => rail.selectAgent(agent.identity.id)}
              onClose={() => void rail.closeAgent(agent.identity.id)}
            />
          </div>
        {/each}
        {#each workspace?.tabs ?? [] as tab, i (tab.id)}
          {@const selected = workspace?.selected?.id === tab.id}
          {@const Icon = tabIcon(tab)}
          {#if !agents.length && !i}<span class="seg-divider" aria-hidden="true"
              ><ChevronRight size={13} /></span
            >{/if}
          <div class="tool-tab" class:selected role="presentation" ondragover={dragOver} ondrop={(event) => dropView(event, tab.id)}>
            {#if renameView === tab.id}
              <form class="tab-rename" onsubmit={(event) => { event.preventDefault(); finishRename(); }}>
                <input aria-label="Rename tab" bind:this={renameInput} bind:value={renameValue} maxlength={160}
                  onkeydown={(event) => { event.stopPropagation(); if (event.key === 'Escape') { renameView = ''; renameOwner = ''; } }} />
                <button type="submit" aria-label="Save tab name">Save</button>
              </form>
            {:else}
            <button
              type="button"
              role="tab"
              aria-selected={selected}
              tabindex={selected ? 0 : -1}
              data-view-id={tab.id}
              draggable="true"
              ondragstart={(event) => startDrag(event, tab.id)}
              ondragend={() => { draggedView = ''; draggedOwner = ''; }}
              oncontextmenu={(event) => { event.preventDefault(); startRename(tab.id, tab.title); }}
              onkeydown={(event) => {
                if (event.key === 'F2' || (event.shiftKey && event.key === 'F10')) {
                  event.preventDefault(); event.stopPropagation(); startRename(tab.id, tab.title);
                } else if (event.altKey && ['ArrowLeft','ArrowRight'].includes(event.key)) {
                  event.preventDefault(); event.stopPropagation();
                  const target = workspace?.tabs[i + (event.key === 'ArrowLeft' ? -1 : 1)];
                  if (target) workspace?.reorder(tab.id, target.id, event.key === 'ArrowRight');
                }
              }}
              title={tab.sharing ? tab.title + ' · Window sharing on' : tab.title}
              onclick={() => workspace?.select(tab.id)}
            >
              {#if tab.sharing}
                <span class="sharing" aria-hidden="true"></span>
                <span class="sr-only">Window sharing on</span>
              {:else}
                <Icon size={14} strokeWidth={1.7} />
              {/if}
              <span class="tab-title">{tab.title}</span>
            </button>
            {/if}
            <button
              type="button"
              class="close"
              tabindex="-1"
              aria-label={`Close ${tab.title}`}
              onclick={() => workspace?.close(tab.id)}><X size={12} /></button
            >
          </div>
        {/each}
      </div>
      {#if moreRight}
        <button type="button" class="action" onclick={() => scrollByPage(1)} aria-label="More tabs"
          ><ChevronRight size={14} /></button
        >
      {/if}
      {#if workspace}
        <WorkspaceAdd {workspace} {rail} {desktop} {notesEnabled} bind:open={menuOpen} />
      {/if}
    {/if}
    <div class="bar-end">
      {#if hasAgents}<AgentActivity {rail} expanded={visible} />{/if}
      {#if workspace?.openPane && (!isPublicPreview || workspace.selected?.kind === 'plan')}
        <button
          type="button"
          class="action expand"
          aria-label={workspace.expanded ? 'Exit full view' : 'Full view'}
          title={workspace.expanded ? 'Exit full view' : 'Full view'}
          aria-pressed={workspace.expanded}
          onclick={() => workspace?.toggleFull()}
        >
          {#if workspace.expanded}<Minimize2 size={13} />
          {:else}<Maximize2 size={13} />{/if}
          {#if !compact}<span>{workspace.expanded ? 'Exit full view' : 'Full view'}</span>{/if}
        </button>
        <button
          type="button"
          class="action"
          title="Return to main chat"
          aria-label="Return to main chat"
          onclick={() => workspace?.main()}
        >
          <PanelRightClose size={15} />
        </button>
      {/if}
      {@render actions?.()}
    </div>
  </div>
{/if}

<style>
  .workspace-bar {
    position: relative;
    container: tabs / inline-size;
    display: flex;
    align-items: center;
    flex: none;
    gap: 4px;
    padding: 6px 9px;
    min-width: 0;
    height: 42px;
    background: var(--color-surface-1);
    border-bottom: 1px solid color-mix(in srgb, var(--color-border) 72%, transparent);
    color: var(--color-text-secondary);
  }
  .agent-strip,
  .worker,
  .bar-end,
  .tool-tab,
  .action,
  .seg-divider,
  [role='tab'],
  .close {
    display: flex;
    align-items: center;
    flex-shrink: 0;
  }
  .agent-strip {
    min-width: 0;
    gap: 3px;
    flex: 0 1 auto;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .agent-strip::-webkit-scrollbar {
    display: none;
  }
  .worker,
  .tool-tab,
  .main-tab,
  .action {
    height: 28px;
  }
  .seg-divider {
    width: 19px;
    color: var(--color-text-muted);
    justify-content: center;
  }
  [role='tab'],
  .action,
  .tool-tab {
    border-radius: 8px;
    transition:
      background 120ms,
      color 120ms;
  }
  [role='tab'] {
    gap: 7px;
    padding: 0 9px;
    height: 28px;
    font-size: 12px;
    font-weight: 500;
    white-space: nowrap;
  }
  .tab-rename { display:flex; align-items:center; gap:4px; padding:2px 4px; }
  .tab-rename input { min-width:70px; width:120px; padding:4px; color:var(--color-text-primary); background:var(--color-surface-0); border:1px solid var(--color-border); }
  .tab-rename button { font-size:var(--text-xs); }
  .tab-title {
    text-overflow: ellipsis;
    overflow: hidden;
    max-width: clamp(100px, 18cqi, 230px);
  }
  .main-tab .tab-title {
    max-width: clamp(105px, 25cqi, 300px);
  }
  .tool-tab {
    padding-right: 5px;
  }
  .sharing {
    flex: none;
    width: 8px;
    height: 8px;
    margin: 0 3px;
    border-radius: 50%;
    background: var(--color-success);
  }
  .tool-tab [role='tab'] {
    padding-right: 5px;
  }
  .close,
  .action {
    justify-content: center;
    color: var(--color-text-muted);
  }
  .action {
    width: 27px;
  }
  .action.previous {
    transform: rotate(180deg);
  }
  .close {
    width: 17px;
    height: 17px;
    border-radius: 5px;
    opacity: 0;
    pointer-events: none;
  }
  .tool-tab:is(:hover, :focus-within, .selected) .close {
    opacity: 1;
    pointer-events: auto;
  }
  .main-tab:hover,
  .tool-tab:hover,
  .action:hover {
    background: var(--color-surface-2);
    color: var(--color-text-primary);
  }
  .close:hover {
    background: color-mix(in srgb, currentColor 12%, transparent);
    color: var(--color-text-primary);
  }
  .main-tab.selected,
  .tool-tab.selected {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }
  button:focus-visible {
    outline: 2px solid var(--color-accent);
    outline-offset: -2px;
  }
  .bar-end {
    margin-left: auto;
    gap: 3px;
  }
  .expand {
    gap: 6px;
    width: auto;
    padding: 0 10px;
    border-radius: var(--radius-full);
    background: var(--color-surface-2);
    color: var(--color-text-secondary);
    font-size: 12px;
  }
  .expand:hover {
    background: var(--color-surface-3);
  }
  @container tabs (max-width:960px) {
    .expand span {
      display: none;
    }
    .expand {
      padding: 0 7px;
    }
  }
  @media (hover: none) {
    .close {
      opacity: 1;
      pointer-events: auto;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    [role='tab'],
    .tool-tab,
    .action {
      transition: none;
    }
  }
</style>
