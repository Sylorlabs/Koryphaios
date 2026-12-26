<script lang="ts">
  import { onMount, tick } from 'svelte';
  import Ellipsis from 'lucide-svelte/icons/ellipsis';
  import GitFork from 'lucide-svelte/icons/git-fork';
  import CalendarClock from 'lucide-svelte/icons/calendar-clock';
  import Bot from 'lucide-svelte/icons/bot';
  import LoaderCircle from 'lucide-svelte/icons/loader-circle';
  import type { Session } from '@koryphaios/shared';
  import { sessionStore } from '$lib/stores/sessions.svelte';
  import { portalToBody } from '$lib/utils/portal';
  import ForkLineageBar from './ForkLineageBar.svelte';
  import PendingResumeBanner from './PendingResumeBanner.svelte';
  import ChatSchedulesPanel from './ChatSchedulesPanel.svelte';
  import OsIcon from './OsIcon.svelte';
  import { computeNodesStore } from '$lib/stores/compute-nodes.svelte';

  interface Props {
    session: Session;
  }

  let { session }: Props = $props();

  let menuOpen = $state(false);
  let forking = $state(false);
  let schedulesFor = $state<string | null>(null);
  let trigger = $state<HTMLButtonElement>();
  let menu = $state<HTMLDivElement>();
  let menuPosition = $state({ left: 0, top: 0 });

  const creator = $derived(
    session.createdByAgent?.sessionId ? sessionStore.getSession(session.createdByAgent.sessionId) : undefined,
  );
  const activeMachine = $derived(computeNodesStore.activeMachineInfo());

  // A schedules panel belongs to the chat that opened it. Switching chats closes it.
  $effect(() => {
    if (schedulesFor && schedulesFor !== session.id) schedulesFor = null;
  });

  async function openMenu() {
    menuOpen = true;
    await tick();
    const rect = trigger?.getBoundingClientRect();
    const width = menu?.offsetWidth ?? 220;
    if (rect) {
      menuPosition = {
        left: Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8)),
        top: rect.bottom + 4,
      };
    }
    menu?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
  }

  function closeMenu(restoreFocus = true) {
    menuOpen = false;
    if (restoreFocus) trigger?.focus({ preventScroll: true });
  }

  async function forkChat() {
    closeMenu(false);
    if (forking) return;
    forking = true;
    try {
      // No message id: the backend forks at the chat's latest finished point.
      await sessionStore.forkSession(session.id);
    } finally {
      forking = false;
    }
  }

  function openSchedules() {
    closeMenu(false);
    schedulesFor = session.id;
  }

  function handleMenuKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeMenu();
      return;
    }
    if (event.key === 'Tab') {
      closeMenu(false);
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const items = [...(menu?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [])];
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? items.length - 1
          : (index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
    items[next]?.focus();
  }

  onMount(() => {
    const dismiss = (event: PointerEvent) => {
      if (!menuOpen) return;
      const target = event.target as Node;
      if (menu?.contains(target) || trigger?.contains(target)) return;
      closeMenu(false);
    };
    window.addEventListener('pointerdown', dismiss);
    return () => window.removeEventListener('pointerdown', dismiss);
  });
</script>

<div class="chat-header-stack" data-testid="chat-header">
  <div class="chat-header">
    <span class="chat-header-title" title={session.title}>{session.title}</span>
    {#if session.createdByAgent}
      <span
        class="chat-header-origin"
        title={creator ? `Created by an agent in “${creator.title}”` : 'Created by an agent in another chat'}
      >
        <Bot size={12} aria-hidden="true" />
        <span class="sr-only">Created by an agent</span>
      </span>
    {/if}
    {#if activeMachine}
      <span
        class="chat-header-machine"
        data-testid="active-machine-pill"
        title={`${activeMachine.machine.id} · ${activeMachine.machine.status}`}
      >
        <OsIcon iconId={activeMachine.target?.icon_id} osFamily={activeMachine.target?.os_family} size={14} />
        <span class="chat-header-machine-label truncate">
          {activeMachine.target?.display_name ?? activeMachine.nodeName}
        </span>
        <span class="chat-header-machine-status">{activeMachine.machine.status}</span>
        <button
          type="button"
          class="chat-header-machine-stop"
          aria-label="Stop and release machine"
          disabled={computeNodesStore.stopping}
          onclick={() => void computeNodesStore.stopMachine(activeMachine?.machine)}
        >
          {computeNodesStore.stopping ? '…' : 'Stop'}
        </button>
      </span>
    {/if}
    <button
      bind:this={trigger}
      type="button"
      class="chat-header-menu-button"
      aria-label={`Chat menu for ${session.title}`}
      aria-haspopup="menu"
      aria-expanded={menuOpen}
      title="Chat menu"
      onclick={() => (menuOpen ? closeMenu() : void openMenu())}
    >
      {#if forking}
        <LoaderCircle size={14} class="animate-spin" aria-hidden="true" />
      {:else}
        <Ellipsis size={14} aria-hidden="true" />
      {/if}
    </button>
  </div>

  {#if session.forkedFromSessionId}
    <ForkLineageBar {session} />
  {/if}

  <PendingResumeBanner sessionId={session.id} />
</div>

{#if menuOpen}
  <div
    use:portalToBody
    bind:this={menu}
    class="chat-header-menu"
    role="menu"
    tabindex="-1"
    aria-label={`Actions for ${session.title}`}
    style={`left: ${menuPosition.left}px; top: ${menuPosition.top}px;`}
    onkeydown={handleMenuKeydown}
  >
    <button type="button" role="menuitem" disabled={forking} onclick={() => void forkChat()}>
      <GitFork size={14} aria-hidden="true" />
      <span><strong>Fork chat</strong><small>Continue in a new chat from the latest finished point</small></span>
    </button>
    <button type="button" role="menuitem" onclick={openSchedules}>
      <CalendarClock size={14} aria-hidden="true" />
      <span><strong>Scheduled tasks</strong><small>Recurring and one-time runs for this chat</small></span>
    </button>
  </div>
{/if}

{#if schedulesFor === session.id}
  <ChatSchedulesPanel
    sessionId={session.id}
    chatTitle={session.title}
    onClose={() => (schedulesFor = null)}
  />
{/if}

<style>
  .chat-header-stack {
    flex-shrink: 0;
  }

  .chat-header {
    display: flex;
    align-items: center;
    gap: 6px;
    min-height: 32px;
    padding: 2px 8px 2px 14px;
    border-bottom: 1px solid var(--color-border);
    background: var(--color-surface-1);
  }

  .chat-header-title {
    min-width: 0;
    flex: 1;
    overflow: hidden;
    color: var(--color-text-secondary);
    font-size: 12px;
    font-weight: 500;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .chat-header-origin {
    display: inline-flex;
    color: var(--color-text-muted);
  }

  .chat-header-machine {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    flex-shrink: 1;
    min-width: 0;
    max-width: 260px;
    height: var(--size-6);
    padding: 0 var(--space-1) 0 var(--space-2);
    border: 1px solid var(--color-border);
    border-radius: var(--radius-full);
    background: var(--color-surface-2);
    color: var(--color-text-secondary);
    font-size: var(--text-xs);
  }
  .chat-header-machine-label {
    min-width: 0;
    font-weight: 600;
    color: var(--color-text-primary);
  }
  .chat-header-machine-status {
    flex-shrink: 0;
    color: var(--color-text-muted);
  }
  .chat-header-machine-stop {
    flex-shrink: 0;
    height: var(--size-5);
    padding: 0 var(--space-2);
    border-radius: var(--radius-full);
    background: var(--color-error-bg);
    color: var(--color-error);
    font-size: var(--text-xs);
    font-weight: 600;
  }
  .chat-header-machine-stop:hover:not(:disabled) { opacity: 0.85; }
  .chat-header-machine-stop:disabled { opacity: 0.5; }

  .chat-header-menu-button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 26px;
    height: 26px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--color-text-muted);
    cursor: pointer;
  }

  .chat-header-menu-button:hover,
  .chat-header-menu-button[aria-expanded='true'] {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }

  .chat-header-menu-button:focus-visible {
    outline: 2px solid color-mix(in srgb, var(--color-accent) 70%, transparent);
    outline-offset: 1px;
  }

  .chat-header-menu {
    position: fixed;
    z-index: 150;
    width: 260px;
    max-width: calc(100vw - 16px);
    padding: 6px;
    border: 1px solid var(--color-border);
    border-radius: 12px;
    background: var(--color-surface-1);
    color: var(--color-text-primary);
    box-shadow: 0 16px 44px rgb(0 0 0 / 28%);
  }

  .chat-header-menu button {
    display: flex;
    width: 100%;
    align-items: flex-start;
    gap: 10px;
    padding: 7px 8px;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: inherit;
    cursor: pointer;
    text-align: left;
  }

  .chat-header-menu button:hover:not(:disabled),
  .chat-header-menu button:focus-visible {
    background: var(--color-surface-3);
    outline: none;
  }

  .chat-header-menu button:disabled {
    opacity: 0.55;
    cursor: default;
  }

  .chat-header-menu button > :global(svg) {
    flex-shrink: 0;
    margin-top: 1px;
    color: var(--color-text-muted);
  }

  .chat-header-menu span {
    display: flex;
    flex-direction: column;
    gap: 1px;
  }

  .chat-header-menu strong {
    font-size: 12px;
    font-weight: 500;
  }

  .chat-header-menu small {
    color: var(--color-text-muted);
    font-size: 11px;
  }
</style>
