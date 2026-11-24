<script lang="ts">
  import { onMount, tick } from 'svelte';
  import GitFork from 'lucide-svelte/icons/git-fork';
  import GitMerge from 'lucide-svelte/icons/git-merge';
  import CheckCheck from 'lucide-svelte/icons/check-check';
  import LoaderCircle from 'lucide-svelte/icons/loader-circle';
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import type { Session } from '@koryphaios/shared';
  import { sessionStore, type ForkMergeMode } from '$lib/stores/sessions.svelte';
  import { messageFocusStore } from '$lib/stores/message-focus.svelte';
  import { portalToBody } from '$lib/utils/portal';

  interface Props {
    session: Session;
  }

  let { session }: Props = $props();

  let menuOpen = $state(false);
  let merging = $state<ForkMergeMode | null>(null);
  let trigger = $state<HTMLButtonElement>();
  let menu = $state<HTMLDivElement>();
  let menuPosition = $state({ left: 0, top: 0 });

  const sourceId = $derived(session.forkedFromSessionId ?? '');
  const source = $derived(sourceId ? sessionStore.getSession(sourceId) : undefined);
  const sourceAvailable = $derived(
    !!source && source.status !== 'archived' && sessionStore.sessions.some((s) => s.id === sourceId),
  );
  const merged = $derived(typeof session.forkMergedAt === 'number');

  function formatWhen(at: number | undefined): string {
    if (typeof at !== 'number') return '';
    const date = new Date(at);
    const now = new Date();
    const time = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    if (date.toDateString() === now.toDateString()) return `today, ${time}`;
    return `${date.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
  }

  function openSource() {
    if (!sourceId) return;
    if (!sessionStore.openSession(sourceId)) return;
    if (session.forkedFromMessageId) messageFocusStore.request(sourceId, session.forkedFromMessageId);
  }

  async function openMenu() {
    menuOpen = true;
    await tick();
    const rect = trigger?.getBoundingClientRect();
    const width = menu?.offsetWidth ?? 260;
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

  async function merge(mode: ForkMergeMode) {
    closeMenu(false);
    if (merging) return;
    merging = mode;
    try {
      await sessionStore.mergeFork(session.id, mode);
    } finally {
      merging = null;
    }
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
    const items = [...(menu?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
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

<div class="fork-lineage" role="group" aria-label="Fork lineage" data-testid="fork-lineage-bar">
  <GitFork size={13} class="shrink-0" aria-hidden="true" />
  <span class="fork-lineage-text">
    Forked from
    {#if sourceAvailable}
      <button
        type="button"
        class="fork-lineage-link"
        onclick={openSource}
        title={session.forkedFromMessageId
          ? 'Open the source chat at the message this fork was taken from'
          : 'Open the source chat'}
      >
        {source?.title ?? 'source chat'}
      </button>
    {:else}
      <span class="fork-lineage-missing" title="The source chat was archived or deleted">
        {source?.title ?? 'a chat that is no longer available'}
      </span>
    {/if}
    {#if session.forkedAt}
      <span class="fork-lineage-sep" aria-hidden="true">·</span>
      <time datetime={new Date(session.forkedAt).toISOString()}>{formatWhen(session.forkedAt)}</time>
    {/if}
  </span>

  {#if merged}
    <span
      class="fork-lineage-merged"
      title={`Merged back ${formatWhen(session.forkMergedAt)}`}
      data-testid="fork-merged-badge"
    >
      <CheckCheck size={12} aria-hidden="true" />
      Merged
    </span>
  {:else}
    <button
      bind:this={trigger}
      type="button"
      class="fork-lineage-merge"
      aria-haspopup="menu"
      aria-expanded={menuOpen}
      disabled={!sourceAvailable || merging !== null}
      title={sourceAvailable
        ? 'Add this fork’s result to the source chat'
        : 'The source chat is not available to merge into'}
      onclick={() => (menuOpen ? closeMenu() : void openMenu())}
    >
      {#if merging}
        <LoaderCircle size={12} class="animate-spin" aria-hidden="true" />
        Merging…
      {:else}
        <GitMerge size={12} aria-hidden="true" />
        Merge back
        <ChevronDown size={11} aria-hidden="true" />
      {/if}
    </button>
  {/if}
</div>

{#if menuOpen}
  <div
    use:portalToBody
    bind:this={menu}
    class="fork-merge-menu"
    role="menu"
    tabindex="-1"
    aria-label="Merge this fork back"
    style={`left: ${menuPosition.left}px; top: ${menuPosition.top}px;`}
    onkeydown={handleMenuKeydown}
  >
    <button type="button" role="menuitem" onclick={() => void merge('summary')}>
      <strong>Merge a summary</strong>
      <span>The fork’s first request and last reply, as one entry.</span>
    </button>
    <button type="button" role="menuitem" onclick={() => void merge('messages')}>
      <strong>Merge the new messages</strong>
      <span>Quote the messages added in this fork, newest first.</span>
    </button>
  </div>
{/if}

<style>
  .fork-lineage {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 30px;
    padding: 4px 12px;
    border-bottom: 1px solid var(--color-border);
    background: var(--color-surface-1);
    color: var(--color-text-muted);
    font-size: 12px;
  }

  .fork-lineage-text {
    display: flex;
    min-width: 0;
    flex: 1;
    align-items: baseline;
    gap: 5px;
    overflow: hidden;
    white-space: nowrap;
  }

  .fork-lineage-link {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    border: 0;
    padding: 0;
    background: transparent;
    color: var(--color-accent);
    cursor: pointer;
    font: inherit;
    text-decoration: underline;
    text-decoration-color: color-mix(in srgb, var(--color-accent) 40%, transparent);
    text-underline-offset: 2px;
  }

  .fork-lineage-link:hover {
    text-decoration-color: var(--color-accent);
  }

  .fork-lineage-missing {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--color-text-secondary);
  }

  .fork-lineage-merged,
  .fork-lineage-merge {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    border-radius: 6px;
    font-size: 12px;
  }

  .fork-lineage-merged {
    color: var(--color-success);
    background: color-mix(in srgb, var(--color-success) 12%, transparent);
  }

  .fork-lineage-merge {
    border: 1px solid var(--color-border);
    background: var(--color-surface-2);
    color: var(--color-text-secondary);
    cursor: pointer;
  }

  .fork-lineage-merge:hover:not(:disabled) {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }

  .fork-lineage-merge:disabled {
    opacity: 0.55;
    cursor: default;
  }

  .fork-lineage-link:focus-visible,
  .fork-lineage-merge:focus-visible {
    outline: 2px solid color-mix(in srgb, var(--color-accent) 70%, transparent);
    outline-offset: 1px;
  }

  .fork-merge-menu {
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

  .fork-merge-menu button {
    display: flex;
    width: 100%;
    flex-direction: column;
    gap: 2px;
    padding: 7px 9px;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: inherit;
    cursor: pointer;
    text-align: left;
  }

  .fork-merge-menu button:hover,
  .fork-merge-menu button:focus-visible {
    background: var(--color-surface-3);
    outline: none;
  }

  .fork-merge-menu strong {
    font-size: 12px;
    font-weight: 500;
  }

  .fork-merge-menu span {
    color: var(--color-text-muted);
    font-size: 11px;
  }
</style>
