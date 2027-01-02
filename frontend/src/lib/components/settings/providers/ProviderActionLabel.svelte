<script lang="ts">
  /**
   * Two-state action label ("Refresh" → "Checking…"). Both labels occupy the
   * same grid cell, reserving the larger intrinsic width, so busy updates
   * cannot move adjacent controls or leave WebKit paint artifacts from an
   * animated size change.
   */
  interface Props {
    busy: boolean;
    idle: string;
    busyLabel?: string;
  }

  let { busy, idle, busyLabel = 'Checking…' }: Props = $props();
</script>

<span class="provider-action-label" class:busy>
  <span class="provider-action-idle">{idle}</span>
  <span class="provider-action-busy" aria-hidden={!busy}>{busyLabel}</span>
</span>

<style>
  .provider-action-label {
    display: inline-grid;
  }
  .provider-action-label > span {
    grid-area: 1 / 1;
  }
  .provider-action-busy {
    visibility: hidden;
  }
  .provider-action-label.busy > .provider-action-idle {
    visibility: hidden;
  }
  .provider-action-label.busy > .provider-action-busy {
    visibility: visible;
  }
</style>
