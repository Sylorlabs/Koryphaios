<script lang="ts">
  import { machineStatusLabels, type MachineStatus } from '$lib/utils/machine-status';

  let { name, status, statusId }: { name: string; status: MachineStatus; statusId?: string } =
    $props();
  const label = $derived(machineStatusLabels[status]);
</script>

<span class="machine-name">
  <span class="truncate">{name}</span>
  <span
    id={statusId}
    class="dot"
    data-machine-status={status}
    data-kory-tooltip={label}
    role="img"
    aria-label={label}
  ></span>
</span>

<style>
  .machine-name {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
    max-width: 100%;
    vertical-align: middle;
  }
  .dot {
    position: relative;
    flex: none;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--color-success);
  }
  .dot[data-machine-status='offline'] {
    background: var(--color-error);
  }
  .dot[data-machine-status='authentication'] {
    background: var(--color-warning);
  }
  /* Make the hover target easier to hit without widening the visible gap. */
  .dot::after {
    content: '';
    position: absolute;
    inset: -5px;
  }
</style>
