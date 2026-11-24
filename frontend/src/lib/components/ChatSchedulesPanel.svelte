<script lang="ts">
  import { tick } from 'svelte';
  import CalendarClock from 'lucide-svelte/icons/calendar-clock';
  import X from 'lucide-svelte/icons/x';
  import { scheduleStore } from '$lib/stores/schedules.svelte';
  import SettingsSwitch from './SettingsSwitch.svelte';
  import ScheduleList from './ScheduleList.svelte';

  interface Props {
    sessionId: string;
    chatTitle: string;
    onClose: () => void;
  }

  let { sessionId, chatTitle, onClose }: Props = $props();

  let includeInactive = $state(false);
  let dialogEl = $state<HTMLDivElement | null>(null);
  const returnFocus = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;

  $effect(() => {
    if (sessionId) void scheduleStore.loadForSession(sessionId, { includeInactive });
  });

  $effect(() => {
    if (!dialogEl) return;
    void tick().then(() => dialogEl?.querySelector<HTMLElement>('[data-initial-focus]')?.focus());
    return () => {
      if (returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
    };
  });

  const list = $derived(scheduleStore.forSession(sessionId));

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key !== 'Tab' || !dialogEl) return;
    const focusable = [
      ...dialogEl.querySelectorAll<HTMLElement>('button:not(:disabled), [href], [tabindex]:not([tabindex="-1"])'),
    ];
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  }
</script>

<div
  class="dialog-overlay"
  role="presentation"
  onmousedown={(event) => {
    if (event.target === event.currentTarget) onClose();
  }}
>
  <div
    bind:this={dialogEl}
    class="dialog chat-schedules"
    role="dialog"
    aria-modal="true"
    aria-labelledby="chat-schedules-title"
    tabindex="-1"
    onkeydown={handleKeydown}
    data-testid="chat-schedules-panel"
  >
    <div class="dialog-header chat-schedules-header">
      <div class="flex min-w-0 items-center gap-2">
        <CalendarClock size={16} aria-hidden="true" style="color: var(--color-accent);" />
        <div class="min-w-0">
          <h2 id="chat-schedules-title" class="dialog-title">Scheduled tasks</h2>
          <p class="chat-schedules-subtitle" title={chatTitle}>{chatTitle}</p>
        </div>
      </div>
      <button
        type="button"
        class="chat-schedules-close"
        aria-label="Close scheduled tasks"
        data-initial-focus
        onclick={onClose}
      >
        <X size={14} />
      </button>
    </div>
    <div class="dialog-body chat-schedules-body">
      <SettingsSwitch
        checked={includeInactive}
        label="Show finished and cancelled"
        description="Include schedules that no longer run."
        onchange={() => {
      includeInactive = !includeInactive;
    }}
        compact
        flat
      />
      {#if list.error}
        <p class="chat-schedules-error" role="alert">
          {list.error}
          <button
            type="button"
            class="chat-schedules-retry"
            onclick={() => void scheduleStore.loadForSession(sessionId, { includeInactive })}
            >Retry</button
          >
        </p>
      {:else if list.loading && !list.loaded}
        <p class="chat-schedules-loading" role="status">Loading scheduled tasks…</p>
      {:else}
        <ScheduleList
          rows={list.rows}
          isCancelling={(id) => scheduleStore.isCancelling(id)}
          onCancel={(row) => void scheduleStore.cancel(row.sessionId, row.id)}
          emptyLabel={includeInactive
            ? 'This chat has no scheduled tasks.'
            : 'This chat has no active scheduled tasks. Ask the agent to schedule one.'}
        />
      {/if}
    </div>
  </div>
</div>

<style>
  .chat-schedules {
    width: min(560px, calc(100vw - 32px));
  }

  .chat-schedules-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px;
  }

  .chat-schedules-subtitle {
    margin: 2px 0 0;
    overflow: hidden;
    color: var(--color-text-muted);
    font-size: 12px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .chat-schedules-close {
    display: inline-flex;
    padding: 4px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--color-text-muted);
    cursor: pointer;
  }

  .chat-schedules-close:hover {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }

  .chat-schedules-body {
    display: flex;
    max-height: min(60vh, 520px);
    flex-direction: column;
    gap: 8px;
    overflow-y: auto;
  }

  .chat-schedules-error,
  .chat-schedules-loading {
    margin: 0;
    font-size: 12px;
  }

  .chat-schedules-error {
    color: var(--color-error);
  }

  .chat-schedules-loading {
    color: var(--color-text-muted);
  }

  .chat-schedules-retry {
    margin-left: 6px;
    border: 0;
    background: transparent;
    color: var(--color-accent);
    cursor: pointer;
    text-decoration: underline;
  }
</style>
