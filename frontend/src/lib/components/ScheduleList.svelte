<script lang="ts">
  import CalendarClock from 'lucide-svelte/icons/calendar-clock';
  import LoaderCircle from 'lucide-svelte/icons/loader-circle';
  import {
    formatScheduleTime,
    scheduleCadenceLabel,
    scheduleKindLabel,
    scheduleTargetLabel,
    type ScheduleRow,
  } from '$lib/utils/schedule-format';

  interface Props {
    rows: ScheduleRow[];
    /** Chat title per row, for the project-wide list. Omit inside one chat. */
    chatTitle?: (sessionId: string) => string | undefined;
    onOpenChat?: (sessionId: string) => void;
    isCancelling: (scheduleId: string) => boolean;
    onCancel: (row: ScheduleRow) => void;
    emptyLabel?: string;
  }

  let {
    rows,
    chatTitle,
    onOpenChat,
    isCancelling,
    onCancel,
    emptyLabel = 'No scheduled tasks.',
  }: Props = $props();

  function statusLabel(row: ScheduleRow): string {
    if (row.status === 'cancelled') return 'Cancelled';
    if (row.status === 'completed') return 'Finished';
    return '';
  }
</script>

{#if rows.length === 0}
  <p class="schedule-empty">{emptyLabel}</p>
{:else}
  <ul class="schedule-list" aria-label="Scheduled tasks">
    {#each rows as row (row.id)}
      {@const inactive = row.status !== 'active'}
      <li class="schedule-row" class:inactive data-testid="schedule-row" data-schedule-id={row.id}>
        <CalendarClock size={14} class="schedule-icon" aria-hidden="true" />
        <div class="schedule-body">
          <div class="schedule-prompt" title={row.prompt}>{row.prompt || 'Untitled task'}</div>
          <div class="schedule-meta">
            <span class="schedule-chip">{scheduleKindLabel(row.schedule)}</span>
            <span>{scheduleCadenceLabel(row.schedule)}</span>
            <span aria-hidden="true">·</span>
            <span>{scheduleTargetLabel(row.target)}</span>
            {#if chatTitle}
              <span aria-hidden="true">·</span>
              {#if onOpenChat}
                <button type="button" class="schedule-chat" onclick={() => onOpenChat?.(row.sessionId)}>
                  {chatTitle(row.sessionId) ?? 'Unavailable chat'}
                </button>
              {:else}
                <span>{chatTitle(row.sessionId) ?? 'Unavailable chat'}</span>
              {/if}
            {/if}
          </div>
          <div class="schedule-next">
            {#if inactive}
              {statusLabel(row)}{row.runCount > 0 ? ` · ran ${row.runCount}×` : ''}
            {:else}
              Next run
              <time datetime={new Date(row.nextRunAt).toISOString()}>{formatScheduleTime(row.nextRunAt)}</time>
              {#if row.runCount > 0}· ran {row.runCount}×{/if}
            {/if}
          </div>
          {#if row.lastError && (inactive || row.consecutiveFailures > 0)}
            <div class="schedule-error" title={row.lastError}>
              {row.status === 'cancelled' ? 'Stopped: ' : 'Failing: '}{row.lastError}
            </div>
          {/if}
        </div>
        {#if !inactive}
          <button
            type="button"
            class="schedule-cancel"
            disabled={isCancelling(row.id)}
            onclick={() => onCancel(row)}
            aria-label={`Cancel scheduled task: ${row.prompt || 'Untitled task'}`}
          >
            {#if isCancelling(row.id)}<LoaderCircle size={12} class="animate-spin" aria-hidden="true" />{/if}
            Cancel
          </button>
        {/if}
      </li>
    {/each}
  </ul>
{/if}

<style>
  .schedule-empty {
    margin: 0;
    padding: 12px 4px;
    color: var(--color-text-muted);
    font-size: 12px;
  }

  .schedule-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .schedule-row {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    padding: 8px 10px;
    border: 1px solid var(--color-border);
    border-radius: 10px;
    background: var(--color-surface-2);
  }

  .schedule-row.inactive {
    opacity: 0.7;
  }

  .schedule-row > :global(.schedule-icon) {
    flex-shrink: 0;
    margin-top: 2px;
    color: var(--color-accent);
  }

  .schedule-body {
    min-width: 0;
    flex: 1;
  }

  .schedule-prompt {
    overflow: hidden;
    color: var(--color-text-primary);
    font-size: 12px;
    font-weight: 500;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .schedule-meta,
  .schedule-next {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 6px;
    margin-top: 3px;
    color: var(--color-text-muted);
    font-size: 11px;
  }

  .schedule-chip {
    padding: 0 6px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--color-accent) 12%, transparent);
    color: var(--color-accent);
    font-weight: 600;
  }

  .schedule-chat {
    border: 0;
    padding: 0;
    background: transparent;
    color: var(--color-text-secondary);
    cursor: pointer;
    font: inherit;
    text-decoration: underline;
    text-underline-offset: 2px;
  }

  .schedule-error {
    margin-top: 2px;
    color: var(--color-error);
    font-size: 11px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .schedule-cancel {
    display: inline-flex;
    flex-shrink: 0;
    align-items: center;
    gap: 4px;
    padding: 3px 10px;
    border: 1px solid var(--color-border);
    border-radius: 6px;
    background: var(--color-surface-1);
    color: var(--color-error);
    cursor: pointer;
    font-size: 12px;
  }

  .schedule-cancel:hover:not(:disabled) {
    background: var(--color-error-bg, var(--color-surface-3));
  }

  .schedule-cancel:disabled {
    opacity: 0.55;
    cursor: default;
  }

  .schedule-cancel:focus-visible,
  .schedule-chat:focus-visible {
    outline: 2px solid color-mix(in srgb, var(--color-accent) 70%, transparent);
    outline-offset: 1px;
  }
</style>
