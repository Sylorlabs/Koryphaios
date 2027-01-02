<script lang="ts">
  /**
   * One card per finished compare group: each attempt's model, status,
   * duration and summary, plus the Critic's ranking when one ran for the group.
   * Built from frontend-visible tool rows (see utils/compare-groups.ts).
   */
  import GitCompare from 'lucide-svelte/icons/git-compare';
  import { formatDuration } from '$lib/utils/format-duration';
  import type { CompareGroupView, CompareAttemptStatus } from '$lib/utils/compare-groups';

  let { group }: { group: CompareGroupView } = $props();

  const STATUS: Record<CompareAttemptStatus, { label: string; color: string }> = {
    completed: { label: 'Completed', color: 'var(--color-success)' },
    failed: { label: 'Failed', color: 'var(--color-error)' },
    cancelled: { label: 'Cancelled', color: 'var(--color-text-muted)' },
    running: { label: 'Running', color: 'var(--color-accent)' },
    background: { label: 'Running in background', color: 'var(--color-accent)' },
  };
</script>

<section
  class="compare-card"
  aria-label={`Compare results: ${group.groupId}`}
  data-testid="compare-results-card"
  data-group-id={group.groupId}
>
  <header class="flex items-center gap-2">
    <GitCompare size={14} class="shrink-0 text-[var(--color-accent)]" />
    <span class="text-xs font-semibold text-[var(--color-text-primary)]">Compare results</span>
    <code class="truncate text-[11px] text-[var(--color-text-muted)]">{group.groupId}</code>
    <span class="ml-auto shrink-0 text-[11px] text-[var(--color-text-muted)]"
      >{group.attempts.length} attempt{group.attempts.length === 1 ? '' : 's'}</span
    >
  </header>
  {#if group.task}
    <p class="mt-1 line-clamp-2 text-[11px] text-[var(--color-text-muted)]">{group.task}</p>
  {/if}

  <ol class="mt-2 space-y-1.5">
    {#each group.attempts as attempt, index (attempt.callId)}
      {@const status = STATUS[attempt.status]}
      <li class="attempt" data-testid="compare-attempt">
        <div class="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
          <span class="font-medium text-[var(--color-text-primary)]">#{attempt.attempt ?? index + 1}</span>
          <span class="truncate text-[var(--color-text-primary)]" data-testid="compare-attempt-model"
            >{attempt.routedModel ?? attempt.requestedModel ?? 'pool model'}</span
          >
          <span class="text-[11px]" style="color: {status.color};">{status.label}</span>
          {#if attempt.durationMs !== null}
            <span class="text-[11px] text-[var(--color-text-muted)]">{formatDuration(attempt.durationMs)}</span>
          {/if}
        </div>
        {#if attempt.summary}
          <p class="mt-0.5 line-clamp-3 text-[11px] leading-relaxed text-[var(--color-text-secondary)]">{attempt.summary}</p>
        {/if}
      </li>
    {/each}
  </ol>

  {#if group.critic}
    <div class="critic" data-testid="compare-critic">
      <div class="text-[11px] font-semibold text-[var(--color-text-primary)]">
        Critic ranking{#if group.critic.status === 'running'} · running{:else if group.critic.status === 'failed'} · failed{/if}
      </div>
      {#if group.critic.ranking}
        <p class="mt-0.5 line-clamp-6 whitespace-pre-line text-[11px] leading-relaxed text-[var(--color-text-secondary)]">
          {group.critic.ranking}
        </p>
      {/if}
    </div>
  {:else}
    <p class="mt-2 text-[11px] text-[var(--color-text-muted)]">No Critic ranked this group.</p>
  {/if}
</section>

<style>
  .compare-card {
    margin-top: 0.5rem;
    border: 1px solid color-mix(in srgb, var(--color-accent) 30%, var(--color-border));
    border-radius: 0.75rem;
    background: var(--color-surface-2);
    padding: 0.65rem 0.75rem;
  }
  .attempt {
    border-radius: 0.5rem;
    background: var(--color-surface-1);
    padding: 0.4rem 0.55rem;
  }
  .critic {
    margin-top: 0.5rem;
    border-top: 1px solid var(--color-border);
    padding-top: 0.45rem;
  }
</style>
