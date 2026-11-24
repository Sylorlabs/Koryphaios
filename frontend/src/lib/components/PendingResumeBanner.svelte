<script lang="ts">
  import { onDestroy } from 'svelte';
  import PauseCircle from 'lucide-svelte/icons/circle-pause';
  import LoaderCircle from 'lucide-svelte/icons/loader-circle';
  import { formatResumeCountdown, pendingResumeStore } from '$lib/stores/pending-resume.svelte';
  import { useSecondClock } from '$lib/utils/now-signal.svelte';
  import { providerLabel } from '$lib/utils/agent-presentation';

  interface Props {
    sessionId: string;
  }

  let { sessionId }: Props = $props();

  const clock = useSecondClock();
  onDestroy(() => clock.unsubscribe());

  // Read the durable record whenever this banner starts showing a chat, so a
  // pause that began while the window was closed is visible on open.
  $effect(() => {
    if (sessionId) void pendingResumeStore.load(sessionId);
  });

  const pending = $derived(pendingResumeStore.get(sessionId));
  const busy = $derived(pendingResumeStore.busy(sessionId));
  const provider = $derived(pending?.provider ? providerLabel(pending.provider) : 'Provider');
  const resumeTime = $derived(
    pending
      ? new Date(pending.resumeAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
      : '',
  );
  // `attempt` counts retries already made, so the next one is attempt + 1.
  const attemptLabel = $derived(
    pending
      ? pending.maxAttempts
        ? `attempt ${Math.min(pending.attempt + 1, pending.maxAttempts)} of ${pending.maxAttempts}`
        : `attempt ${pending.attempt + 1}`
      : '',
  );

  const countdown = $derived(pending ? formatResumeCountdown(pending.resumeAt - clock.now) : '');
  const summary = $derived(
    pending
      ? pending.state === 'resuming'
        ? `Resuming after the ${provider} usage limit`
        : `Paused: ${provider} usage limit. Resumes at ${resumeTime}, ${attemptLabel}.`
      : '',
  );
</script>

{#if pending}
  <div
    class="pending-resume"
    role="region"
    aria-label="Automatic resume"
    data-testid="pending-resume-banner"
    data-session-id={sessionId}
  >
    {#if pending.state === 'resuming'}
      <LoaderCircle size={14} class="shrink-0 animate-spin" aria-hidden="true" />
    {:else}
      <PauseCircle size={14} class="shrink-0" aria-hidden="true" />
    {/if}
    <!-- One stable sentence for assistive tech; the ticking countdown is visual only. -->
    <span class="sr-only" role="status" aria-live="polite">{summary}</span>
    <span class="pending-resume-text" aria-hidden="true" title={pending.message || undefined}>
      {#if pending.state === 'resuming'}
        Resuming after the {provider} usage limit…
      {:else}
        <strong>Paused:</strong> {provider} usage limit · resumes at {resumeTime}
        <span class="pending-resume-countdown">({countdown})</span>
        · {attemptLabel}
      {/if}
    </span>
    <span class="pending-resume-actions">
      <button
        type="button"
        class="pending-resume-action primary"
        disabled={pending.state === 'resuming' || busy !== undefined}
        onclick={() => void pendingResumeStore.resumeNow(sessionId)}
      >
        {#if busy === 'resume'}<LoaderCircle size={12} class="animate-spin" aria-hidden="true" />{/if}
        Resume now
      </button>
      <button
        type="button"
        class="pending-resume-action"
        disabled={pending.state === 'resuming' || busy !== undefined}
        onclick={() => void pendingResumeStore.cancel(sessionId)}
        aria-label="Cancel the automatic resume"
      >
        Cancel
      </button>
    </span>
  </div>
{/if}

<style>
  .pending-resume {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 10px;
    padding: 6px 12px;
    border-bottom: 1px solid color-mix(in srgb, var(--color-warning) 35%, var(--color-border));
    background: color-mix(in srgb, var(--color-warning) 10%, var(--color-surface-1));
    color: var(--color-text-primary);
    font-size: 12px;
  }

  .pending-resume > :global(svg) {
    color: var(--color-warning);
  }

  .pending-resume-text {
    min-width: 0;
    flex: 1 1 260px;
  }

  .pending-resume-text strong {
    font-weight: 600;
  }

  .pending-resume-countdown {
    color: var(--color-text-muted);
    font-variant-numeric: tabular-nums;
  }

  .pending-resume-actions {
    display: inline-flex;
    gap: 6px;
  }

  .pending-resume-action {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 3px 10px;
    border: 1px solid var(--color-border);
    border-radius: 6px;
    background: var(--color-surface-2);
    color: var(--color-text-secondary);
    cursor: pointer;
  }

  .pending-resume-action.primary {
    border-color: color-mix(in srgb, var(--color-accent) 50%, var(--color-border));
    color: var(--color-accent);
  }

  .pending-resume-action:hover:not(:disabled) {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }

  .pending-resume-action:disabled {
    opacity: 0.55;
    cursor: default;
  }

  .pending-resume-action:focus-visible {
    outline: 2px solid color-mix(in srgb, var(--color-accent) 70%, transparent);
    outline-offset: 1px;
  }
</style>
