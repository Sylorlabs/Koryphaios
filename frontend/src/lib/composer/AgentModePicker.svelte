<script lang="ts">
  // The composer's agent-execution-mode menu (Auto / Single / Multi). Posture
  // state lives in the approval-posture composable; this owns the menu surface.
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import Check from 'lucide-svelte/icons/check';
  import type { ApprovalPosture } from './approval-posture.svelte';

  interface Props {
    posture: ApprovalPosture;
  }

  let { posture }: Props = $props();

  let open = $state(false);

  function handleClickOutside(e: MouseEvent) {
    if (!(e.target as HTMLElement).closest('.agent-mode-picker')) open = false;
  }
</script>

<svelte:window onclick={handleClickOutside} />

<div class="agent-mode-picker relative" data-testid="composer-agent-mode-control">
  <button
    type="button"
    class="agent-mode-trigger flex min-h-9 items-center gap-1.5 text-[11px] font-medium px-2.5 py-1.5 rounded-md transition-colors {posture
      .agentExecutionModeMeta.className}"
    onclick={() => (open = !open)}
    title={posture.agentExecutionModeMeta.title}
    aria-haspopup="menu"
    aria-expanded={open}
    aria-label={`Agent mode: ${posture.agentExecutionModeMeta.label}`}
  >
    <posture.agentExecutionModeMeta.icon size={12} />
    <span class="composer-control-label" data-collapse-rank="5"
      >{posture.agentExecutionModeMeta.label}</span
    >
    <ChevronDown size={10} class="opacity-60" data-collapse-rank="5" />
  </button>
  {#if open}
    <div
      class="absolute bottom-full right-0 mb-1.5 w-56 rounded-xl border shadow-xl z-30 overflow-hidden"
      style="background: var(--color-surface-2); border-color: var(--color-border);"
      role="menu"
    >
      {#each posture.agentModeOptions as option (option.value)}
        {@const active = posture.agentExecutionMode === option.value}
        <button
          type="button"
          role="menuitemradio"
          aria-checked={active}
          class="w-full flex items-start gap-2.5 px-3 py-2 text-left transition-colors hover:bg-[var(--color-surface-3)]"
          onclick={() => {
            open = false;
            posture.setAgentExecutionMode(option.value);
          }}
        >
          <option.icon
            size={13}
            class="mt-0.5 shrink-0"
            style="color: {active ? 'var(--color-accent)' : 'var(--color-text-muted)'};"
          />
          <span class="min-w-0 flex-1">
            <span
              class="block text-[11px] font-medium"
              style="color: {active ? 'var(--color-accent)' : 'var(--color-text-primary)'};"
              >{option.label}</span
            >
            <span class="block text-[11px]" style="color: var(--color-text-muted);"
              >{option.description}</span
            >
          </span>
          {#if active}
            <Check size={12} class="mt-0.5 shrink-0" style="color: var(--color-accent);" />
          {/if}
        </button>
      {/each}
    </div>
  {/if}
</div>

<style>
  /* The composer card owns the `composer` inline-size container (declared on
     .command-input); descendants inside child components answer the same
     container query. */
  @container composer (max-width: 760px) {
    .agent-mode-trigger {
      gap: 0.375rem;
      padding-inline: 0.5rem;
      font-size: 0.75rem;
    }
  }
</style>
