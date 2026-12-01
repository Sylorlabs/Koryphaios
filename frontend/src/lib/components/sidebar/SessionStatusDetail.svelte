<script lang="ts">
  import { fade, scale } from 'svelte/transition';
  import { sessionStore } from '$lib/stores/sessions.svelte';
  import { wsStore } from '$lib/stores/websocket.svelte';
  import { statusChartBackground } from '$lib/utils/status-pie';
  import { isSessionStopped, statusColor, statusLabel } from './sidebar-utils';
  import type { ProjectSessionGroup } from './types';

  interface Props {
    project: ProjectSessionGroup;
    onClose: () => void;
  }

  let { project, onClose }: Props = $props();
</script>

  <div class="status-detail-backdrop" role="presentation" transition:fade={{ duration: 160 }}>
    <button
      type="button"
      class="absolute inset-0 bg-black/35 backdrop-blur-[2px]"
      aria-label="Close status details"
      onclick={() => onClose()}
    ></button>
    <div
      class="status-detail-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby="status-detail-title"
      transition:scale={{ duration: 240, start: 0.88 }}
    >
      <div class="status-detail-header">
        <div
          class="status-detail-chart"
          style:background={statusChartBackground(project.statusSlices)}
        >
          <span
            >{project.statusSlices.reduce((sum, slice) => sum + slice.count, 0)}</span
          >
        </div>
        <div class="min-w-0 flex-1">
          <h2 id="status-detail-title">{project.label} activity</h2>
          <p>Click any item to jump directly to the session that needs attention.</p>
        </div>
        <button
          type="button"
          class="status-detail-close"
          aria-label="Close status details"
          onclick={() => onClose()}>Close</button
        >
      </div>
      <div class="status-detail-summary">
        {#each project.statusSlices as slice (slice.key)}
          <div class="status-detail-stat">
            <span class="status-swatch" style:background={slice.color}></span><strong
              >{slice.count}</strong
            ><span>{slice.label}</span>
          </div>
        {/each}
      </div>
      <div class="status-detail-list">
        {#each project.sessions as session (session.id)}
          {@const managerStatus = wsStore.getManagerStatusForSession(session.id)}
          {@const workerStatuses = wsStore.getAgentStatusesForSession(session.id)}
          {@const cancelled = isSessionStopped(session.id)}
          {@const outcomeLabel = cancelled ? 'Cancelled' : statusLabel(managerStatus)}
          {@const outcomeColor = cancelled ? 'var(--color-text-muted)' : statusColor(managerStatus)}
          <button
            type="button"
            class="status-detail-row"
            onclick={() => {
              onClose();
              sessionStore.activeSessionId = session.id;
            }}
          >
            <span class="status-detail-dot" style:background={outcomeColor}></span>
            <span class="min-w-0 flex-1"
              ><strong>{session.title}</strong><small
                >{workerStatuses.length
                  ? `${workerStatuses.length} worker${workerStatuses.length === 1 ? '' : 's'} · `
                  : ''}{outcomeLabel}</small
              ></span
            >
            <span class="status-detail-state" style:color={outcomeColor}>{outcomeLabel}</span>
          </button>
        {/each}
      </div>
    </div>
  </div>

<style>
  .status-detail-backdrop {
    position: fixed;
    inset: 0;
    z-index: var(--z-modal, 70);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
  }
  .status-detail-dialog {
    position: relative;
    z-index: 1;
    width: min(440px, 100%);
    max-height: min(680px, calc(100vh - 40px));
    overflow: hidden;
    border: 1px solid var(--color-border-bright);
    border-radius: 18px;
    padding: 20px;
    background: var(--color-surface-1);
    box-shadow: 0 24px 70px color-mix(in srgb, var(--color-surface-0) 78%, transparent);
  }
  .status-detail-header {
    display: flex;
    align-items: center;
    gap: 14px;
  }
  .status-detail-chart {
    display: flex;
    width: 58px;
    height: 58px;
    flex: 0 0 auto;
    align-items: center;
    justify-content: center;
    border-radius: 999px;
    animation: status-chart-in 340ms cubic-bezier(0.2, 0.8, 0.2, 1) both;
  }
  .status-detail-chart::before {
    content: '';
    position: absolute;
    width: 40px;
    height: 40px;
    border-radius: 999px;
    background: var(--color-surface-1);
  }
  .status-detail-chart span {
    position: relative;
    z-index: 1;
    color: var(--color-text-primary);
    font-size: 15px;
    font-weight: 700;
  }
  .status-detail-header h2 {
    color: var(--color-text-primary);
    font-size: 15px;
    font-weight: 700;
  }
  .status-detail-header p {
    margin-top: 4px;
    color: var(--color-text-muted);
    font-size: 11px;
    line-height: 1.45;
  }
  .status-detail-close {
    flex: 0 0 auto;
    border-radius: 8px;
    padding: 5px 7px;
    color: var(--color-text-muted);
    font-size: 11px;
  }
  .status-detail-close:hover {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }
  .status-detail-summary {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-top: 17px;
    border-top: 1px solid var(--color-border);
    border-bottom: 1px solid var(--color-border);
    padding: 12px 0;
  }
  .status-detail-stat {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--color-text-muted);
    font-size: 11px;
  }
  .status-detail-stat strong {
    color: var(--color-text-primary);
    font-size: 13px;
  }
  .status-detail-list {
    max-height: 360px;
    overflow-y: auto;
    padding-top: 8px;
  }
  .status-detail-row {
    display: flex;
    width: 100%;
    align-items: center;
    gap: 10px;
    border-radius: 10px;
    padding: 9px 8px;
    text-align: left;
  }
  .status-detail-row:hover {
    background: var(--color-surface-2);
  }
  .status-detail-dot {
    width: 8px;
    height: 8px;
    flex: 0 0 auto;
    border-radius: 999px;
  }
  .status-detail-row strong,
  .status-detail-row small {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .status-detail-row strong {
    color: var(--color-text-primary);
    font-size: 11px;
    font-weight: 600;
  }
  .status-detail-row small {
    margin-top: 2px;
    color: var(--color-text-muted);
    font-size: 11px;
  }
  .status-detail-state {
    flex: 0 0 auto;
    font-size: 11px;
    font-weight: 600;
  }
  @keyframes status-chart-in {
    from {
      opacity: 0;
      transform: scale(0.65) rotate(-22deg);
    }
    to {
      opacity: 1;
      transform: scale(1) rotate(0);
    }
  }

  .status-swatch {
    width: 7px;
    height: 7px;
    border-radius: var(--radius-full);
  }

</style>
