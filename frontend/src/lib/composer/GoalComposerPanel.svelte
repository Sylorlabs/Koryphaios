<script lang="ts">
  import Target from 'lucide-svelte/icons/target';
  import X from 'lucide-svelte/icons/x';
  import KorySelect from '$lib/components/KorySelect.svelte';
  import { goalDisplayStore } from '$lib/stores/goal-display.svelte';
  import { agentSettingsStore } from '$lib/stores/agent-settings.svelte';
  import type { GoalScope } from '@koryphaios/shared';
  import { goalScopeOptions, type GoalComposer } from './goal-composer.svelte';

  interface Props {
    goal: GoalComposer;
  }

  let { goal }: Props = $props();
</script>

{#if goalDisplayStore.composer && goal.showComposer}
  <div
    class="mb-3 rounded-lg px-2 py-2"
    style="background: color-mix(in srgb, var(--color-accent) 4%, var(--color-surface-1));"
    role="group"
    aria-label="New goal"
  >
    <div class="flex items-center gap-2">
      <Target size={14} class="shrink-0 text-[var(--color-accent)]" />
      <span class="text-xs font-semibold text-[var(--color-text-primary)]">New goal</span>
      <button
        type="button"
        class="ml-auto rounded p-1 text-[var(--color-text-muted)] hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text-primary)]"
        aria-label="Close goal composer"
        title="Close goal composer"
        onclick={() => (goal.showComposer = false)}><X size={13} /></button
      >
    </div>
    <div class="mt-2 flex gap-2">
      <input
        bind:this={goal.inputRef}
        aria-label="Goal objective"
        class="min-w-0 flex-1 rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-1)] px-2.5 py-1.5 text-xs text-[var(--color-text-primary)] placeholder:text-[var(--color-text-muted)]"
        placeholder="What should Koryphaios finish?"
        bind:value={goal.objective}
        onkeydown={(event) => {
          if (event.key === 'Enter') void goal.create();
        }}
      />
      <button
        type="button"
        class="shrink-0 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors"
        style="background: var(--color-accent); color: var(--color-on-accent);"
        onclick={() => void goal.create()}
        aria-label={agentSettingsStore.settings.automaticGoalDriving
          ? 'Create and start goal'
          : 'Create goal'}
      >
        {agentSettingsStore.settings.automaticGoalDriving ? 'Create & start' : 'Create'}
      </button>
    </div>
    <div class="mt-2 flex flex-wrap items-center gap-2">
      <div class="min-w-0 flex-1 sm:max-w-56">
        <KorySelect
          compact
          value={goal.scope}
          label="Goal scope"
          options={goalScopeOptions}
          onchange={(value) => (goal.scope = value as GoalScope)}
        />
      </div>
      <p class="min-w-0 flex-1 text-[11px] text-[var(--color-text-muted)]">
        {agentSettingsStore.settings.automaticGoalDriving
          ? 'Starts automatically with the selected composer model and continues until done, paused, stopped, or genuinely blocked.'
          : 'Automatic start is off. The goal will wait until you press Start.'}
      </p>
    </div>
    {#if goal.draftRecovered}
      <p class="mt-1.5 text-[11px] text-[var(--color-success)]">
        Recovered unsent goal draft on this device.
      </p>
    {/if}
    {#if goal.error}<p class="mt-1.5 text-xs text-[var(--color-error)]" role="alert">
        {goal.error}
      </p>{/if}
  </div>
{/if}
