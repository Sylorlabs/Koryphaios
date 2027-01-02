<script module lang="ts">
  import MessagesSquare from 'lucide-svelte/icons/messages-square';
  import SquareTerminal from 'lucide-svelte/icons/square-terminal';
  import NotebookPen from 'lucide-svelte/icons/notebook-pen';
  import Paperclip from 'lucide-svelte/icons/paperclip';
  import Image from 'lucide-svelte/icons/image';
  import Film from 'lucide-svelte/icons/film';
  import Volume2 from 'lucide-svelte/icons/volume-2';
  import FileText from 'lucide-svelte/icons/file-text';
  import { chatMediaKind, chatMediaMimeType } from '@koryphaios/shared';
  import type { WorkspaceTab } from './workspace-tabs.svelte';
  import GitCompare from 'lucide-svelte/icons/git-compare';
  import Globe from 'lucide-svelte/icons/globe';
  import AppWindow from 'lucide-svelte/icons/app-window';
  import Smartphone from 'lucide-svelte/icons/smartphone';
  import TabletSmartphone from 'lucide-svelte/icons/tablet-smartphone';
  import ListChecks from 'lucide-svelte/icons/list-checks';
  import CalendarClock from 'lucide-svelte/icons/calendar-clock';
  export const viewIcons = {
    chat: MessagesSquare,
    terminal: SquareTerminal,
    notes: NotebookPen,
    file: Paperclip,
    changes: GitCompare,
    schedules: CalendarClock,
    browser: Globe,
    window: AppWindow,
    ios: Smartphone,
    android: TabletSmartphone,
    plan: ListChecks,
  };
  const mediaIcons = { image: Image, video: Film, audio: Volume2 };
  export function tabIcon(tab: WorkspaceTab) {
    if (!tab.file) return viewIcons[tab.kind];
    const kind = chatMediaKind(chatMediaMimeType(tab.file.name, tab.file.type));
    return kind ? mediaIcons[kind] : FileText;
  }
</script>

<script lang="ts">
  import { tick } from 'svelte';
  import Plus from 'lucide-svelte/icons/plus';
  import Bot from 'lucide-svelte/icons/bot';
  import ChevronRight from 'lucide-svelte/icons/chevron-right';
  import type { AgentRailState } from './useAgentRail.svelte';
  import { portalToBody } from '$lib/utils/portal';
  import { viewNames, type ViewKind, type WorkspaceTabs } from './workspace-tabs.svelte';
  import { isPublicPreview } from '$lib/demo-flags';
  import { isSampleWorkspaceView } from '$lib/public-preview-ui';

  let {
    workspace,
    rail,
    notesEnabled,
    desktop,
    open = $bindable(false),
  }: {
    workspace: WorkspaceTabs;
    rail: AgentRailState;
    notesEnabled: boolean;
    desktop: boolean;
    open?: boolean;
  } = $props();
  const names = {
    ...viewNames,
    chat: 'New side chat',
    terminal: 'Open terminal',
    notes: 'Open note',
    file: 'Open files…',
    changes: 'View changes',
    schedules: 'Scheduled tasks',
    plan: 'View plan',
    browser: 'New browser tab',
    window: 'Show app window',
  };
  const hintId = $props.id();
  let button: HTMLButtonElement;
  let picker: HTMLInputElement;
  let picked: ((files: FileList) => void) | undefined;
  let dropping = $state(false);
  let menu: HTMLDivElement | undefined = $state();
  let position = $state('');
  let showAgents = $state(false);
  let agentError = $state('');
  const agentMenuId = hintId + '-agents';

  async function stopAgent(id: string) {
    if (isPublicPreview) return;
    const session = rail.sessionId;
    agentError = '';
    try {
      await rail.stopAgent(id);
    } catch (error) {
      if (session === rail.sessionId)
        agentError = error instanceof Error ? error.message : String(error);
    }
  }
  const items = $derived(
    (Object.keys(viewNames) as ViewKind[]).filter(
      (kind) =>
        (isPublicPreview || notesEnabled || kind !== 'notes') && (desktop || !['ios', 'android'].includes(kind)),
    ),
  );

  function close(restore = false) {
    open = false;
    showAgents = false;
    agentError = '';
    if (restore) button.focus({ preventScroll: true });
  }

  // Leave editors, terminal paste and the chat attachment area in charge of
  // their own files. The tab strip is available even above a native webview.
  function fileTarget(event: Event) {
    if (isPublicPreview) return false;
    const el = event.target;
    return (
      !event.defaultPrevented &&
      el instanceof Element &&
      !!el.closest('.workspace-bar, .side-view') &&
      !el.closest('input, textarea, [contenteditable], .xterm, .notes-workspace')
    );
  }

  function drag(event: DragEvent) {
    if (isPublicPreview) {
      if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
      return;
    }
    dropping = fileTarget(event) && !!event.dataTransfer?.types.includes('Files');
    if (!dropping || !event.dataTransfer) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  }

  function receive(event: DragEvent | ClipboardEvent) {
    dropping = false;
    if (isPublicPreview) {
      const types = 'clipboardData' in event ? event.clipboardData?.types : event.dataTransfer?.types;
      if (types?.includes('Files')) event.preventDefault();
      return;
    }
    if (!fileTarget(event)) return;
    const files = ('clipboardData' in event ? event.clipboardData : event.dataTransfer)?.files;
    if (!files?.length) return;
    event.preventDefault();
    close();
    workspace.openFiles(files);
  }
  async function show(last = false) {
    const rect = button.getBoundingClientRect();
    const left = Math.max(8, Math.min(rect.left - 5, window.innerWidth - 232));
    position = `left:${left}px;top:${rect.bottom + 6}px;max-height:${Math.max(80, window.innerHeight - rect.bottom - 16)}px`;
    open = true;
    await tick();
    const buttons = enabledMenuButtons();
    buttons[last ? buttons.length - 1 : 0]?.focus();
  }
  function enabledMenuButtons() {
    return [...(menu?.querySelectorAll<HTMLButtonElement>('button') ?? [])].filter(
      (item) => !item.disabled,
    );
  }
  function onkey(event: KeyboardEvent) {
    if (event.key === 'Tab') {
      close(true);
      return;
    }
    if (!['Escape', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.stopPropagation();
    event.preventDefault();
    if (event.key === 'Escape') return close(true);
    const buttons = enabledMenuButtons();
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const index =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? buttons.length - 1
          : (current + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
    buttons[index]?.focus();
  }
</script>

{#if !isPublicPreview}
<input
  bind:this={picker}
  type="file"
  multiple
  hidden
  aria-label="Open local files"
  onchange={() => {
    if (picker.files) picked?.(picker.files);
    picker.value = '';
    picked = undefined;
  }}
/>
{/if}
<svelte:window
  ondragover={drag}
  ondragleave={(event) => {
    if (!event.relatedTarget) dropping = false;
  }}
  ondragend={() => (dropping = false)}
  ondrop={receive}
  onpaste={receive}
  onpointerdown={(event) => {
    if (open && !menu?.contains(event.target as Node) && !button.contains(event.target as Node))
      close();
  }}
  onresize={() => {
    if (open) close(true);
  }}
/>
<span class="sr-only" id={hintId}
  >{isPublicPreview ? 'Open scripted Northstar workspace views. No files, processes or connected devices are accessed.' : 'Drop files on the tab bar or paste a file with a tab focused.'}</span
>
<button
  type="button"
  class="add"
  aria-label="New workspace tab"
  aria-describedby={hintId}
  title="New workspace tab"
  bind:this={button}
  aria-expanded={open}
  aria-haspopup="menu"
  onclick={() => (open ? close() : void show())}
  onkeydown={(event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      void show(event.key === 'ArrowUp');
    }
  }}><Plus size={16} strokeWidth={1.7} /></button
>
{#if dropping}
  <span class="file-drop" role="status"><Paperclip size={15} />Open files in tabs</span>
{/if}
{#if open}
  <div
    use:portalToBody
    bind:this={menu}
    role="menu"
    tabindex="-1"
    aria-label="New workspace tab"
    class="workspace-menu"
    style={position}
    onkeydown={onkey}
  >
    {#each items as kind}
      {@const Icon = viewIcons[kind]}
      {#if kind === 'browser' || kind === 'ios'}<div role="separator"></div>{/if}
      <button
        type="button"
        role="menuitem"
        tabindex="-1"
        disabled={(isPublicPreview && !isSampleWorkspaceView(kind)) || (kind === 'chat' && workspace.creating)}
        title={isPublicPreview
          ? isSampleWorkspaceView(kind) ? 'Open sample view' : 'Available in the desktop app'
          : undefined}
        onclick={() => {
          if (isPublicPreview && !isSampleWorkspaceView(kind)) return;
          close(true);
          if (kind === 'file') {
            picked = workspace.filePicker();
            picker.click();
          } else void workspace.open(kind);
        }}
      >
        <Icon size={15} strokeWidth={1.7} />
        {kind === 'chat' && workspace.creating ? 'Creating chat…' : names[kind]}
      </button>
    {/each}
    {#if !isPublicPreview}
    <div role="separator"></div>
    <button
      type="button"
      role="menuitem"
      tabindex="-1"
      aria-expanded={showAgents}
      aria-controls={agentMenuId}
      onpointerenter={() => (showAgents = true)}
      onfocus={() => (showAgents = true)}
      onclick={() => (showAgents = true)}
    >
      <Bot size={15} strokeWidth={1.7} /> Agents <ChevronRight size={13} />
    </button>
    {#if showAgents}
      <div role="group" aria-label="Subagents" id={agentMenuId} class="agent-menu">
        <button
          type="button"
          role="menuitem"
          tabindex="-1"
          disabled
          title="Direct creation is pending durable worker admission">Create subagent…</button
        >
        <small>Direct creation is not yet available. Ask the manager to delegate.</small>
        {#each rail.activityAgents ?? [] as agent (agent.identity.id)}
          <button
            type="button"
            role="menuitem"
            tabindex="-1"
            aria-label={'Open ' + agent.identity.name + ' (' + agent.status + ')'}
            onclick={() => {
              rail.selectAgent(agent.identity.id);
              close(true);
            }}
          >
            <span class="agent-label">{agent.identity.name}</span><small>{agent.status}</small>
          </button>
          {#if !['done', 'idle', 'error'].includes(agent.status)}
            <button
              type="button"
              role="menuitem"
              tabindex="-1"
              class="agent-stop"
              onclick={() => void stopAgent(agent.identity.id)}>Stop {agent.identity.name}</button
            >
          {/if}
        {:else}
          <small>No subagents in this chat</small>
        {/each}
        <small>Archive and delete are not yet available.</small>
        {#if agentError}<p role="alert">{agentError}</p>{/if}
      </div>
    {/if}
    {/if}
  </div>
{/if}

<style>
  .file-drop {
    position: absolute;
    inset: 3px 6px;
    z-index: 10;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 8px;
    pointer-events: none;
    border: 1px dashed var(--color-accent);
    border-radius: 9px;
    background: var(--color-surface-2);
    color: var(--color-text-primary);
    font-size: 13px;
  }
  .add {
    flex: none;
    display: grid;
    place-items: center;
    width: 28px;
    height: 28px;
    color: var(--color-text-muted);
    border-radius: 8px;
  }
  .add:hover,
  .add[aria-expanded='true'] {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }
  .add:focus-visible {
    outline: 2px solid var(--color-accent);
  }
  .workspace-menu {
    position: fixed;
    z-index: 500;
    width: min(224px, calc(100vw - 16px));
    overflow: auto;
    background: var(--color-surface-2);
    color: var(--color-text-primary);
    padding: 5px;
    border: 1px solid var(--color-border);
    border-radius: 13px;
    box-shadow:
      0 8px 30px rgb(0 0 0 / 18%),
      0 2px 6px rgb(0 0 0 / 8%);
  }
  .workspace-menu button {
    width: 100%;
    display: flex;
    gap: 11px;
    align-items: center;
    height: 34px;
    padding: 0 10px;
    font-size: var(--text-sm);
    border-radius: 8px;
    text-align: left;
  }
  .workspace-menu button :global(svg) {
    color: var(--color-text-secondary);
  }
  .workspace-menu button:focus-visible,
  .workspace-menu button:hover {
    outline: none;
    background: var(--color-surface-3);
  }
  .workspace-menu button:disabled {
    opacity: 0.6;
  }
  .agent-menu {
    padding: 0 4px 4px 14px;
  }
  .agent-menu small {
    display: block;
    padding: 4px;
    color: var(--color-text-secondary);
  }
  .agent-label {
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .agent-menu .agent-stop {
    color: var(--color-text-secondary);
    font-size: 12px;
  }
  .agent-menu [role='alert'] {
    font-size: 12px;
    overflow-wrap: anywhere;
  }
  [role='separator'] {
    margin: 5px 6px;
    height: 1px;
    background: var(--color-border);
  }
</style>
