<script lang="ts">
  import CalendarClock from 'lucide-svelte/icons/calendar-clock';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import { scheduleStore } from '$lib/stores/schedules.svelte';
  import SettingsSwitch from './SettingsSwitch.svelte';
  import ScheduleList from './ScheduleList.svelte';

  interface Props {
    sessionId: string;
    chatTitle: string;
  }

  let { sessionId, chatTitle }: Props = $props();

  let includeInactive = $state(true);
  $effect(() => {
    if (sessionId) void scheduleStore.loadForSession(sessionId, { includeInactive });
  });

  const list = $derived(scheduleStore.forSession(sessionId));

</script>

<section class="chat-schedules" aria-labelledby="chat-schedules-title" data-testid="chat-schedules-panel">
    <div class="chat-schedules-header">
      <div class="flex min-w-0 items-center gap-2">
        <CalendarClock size={16} aria-hidden="true" style="color: var(--color-accent);" />
        <div class="min-w-0">
          <h2 id="chat-schedules-title" class="chat-schedules-title">Scheduled tasks</h2>
          <p class="chat-schedules-subtitle" title={chatTitle}>{chatTitle}</p>
        </div>
      </div>
      <button type="button" class="refresh-schedules" aria-label="Refresh scheduled tasks" disabled={list.loading}
        onclick={() => void scheduleStore.loadForSession(sessionId, { includeInactive })}>
        <RefreshCw size={14} />
      </button>
    </div>
    <div class="chat-schedules-body">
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
</section>

<style>
  .chat-schedules {
    display: flex; flex-direction: column; flex: 1; min-height: 0; min-width: 0; height: 100%;
  }

  .chat-schedules-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px; padding: 10px; border-bottom: 1px solid var(--color-border);
  }

  .refresh-schedules { color: var(--color-text-secondary); background: transparent; border: 0; padding: 4px; cursor: pointer; }
  .chat-schedules-subtitle {
    margin: 2px 0 0;
    overflow: hidden;
    color: var(--color-text-muted);
    font-size: 12px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .chat-schedules-body {
    display: flex;
    flex: 1; min-height: 0; padding: 10px;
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
