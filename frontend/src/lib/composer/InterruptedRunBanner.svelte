<script lang="ts">
  import X from 'lucide-svelte/icons/x';
  import { RESUME_PROMPT, type InterruptedRun } from './interrupted-run.svelte';

  let { interrupted }: { interrupted: InterruptedRun } = $props();
</script>

<!-- The last run was cut off by a backend restart. Kory cannot resume a
     provider stream across a restart, so offer one explicit continuation. -->
<div
  class="mb-2 flex flex-wrap items-center gap-2 rounded-md px-3 py-2"
  style="background: var(--color-surface-2); border: 1px solid var(--color-border);"
  data-testid="composer-restart-resume"
>
  <span class="min-w-48 flex-1 text-xs text-[var(--color-text-secondary)]"
    >The last turn stopped when Koryphaios restarted.</span
  >
  <button
    type="button"
    class="shrink-0 rounded px-2 py-1 text-xs font-medium text-[var(--color-accent)] hover:bg-[var(--color-surface-3)]"
    onclick={() => void interrupted.resume()}
    title={RESUME_PROMPT}>Resume</button
  >
  <button
    type="button"
    class="shrink-0 rounded p-1 text-[var(--color-text-muted)] hover:bg-[var(--color-surface-3)]"
    aria-label="Dismiss"
    onclick={() => interrupted.dismiss()}><X size={13} /></button
  >
</div>
