<script lang="ts">
  // The "+" more-actions menu: verified-goal creation and settings, the
  // checklist panel, and workflow attach. Owns its open state and
  // outside-click dismissal like the attach menu.
  import Plus from 'lucide-svelte/icons/plus';
  import Target from 'lucide-svelte/icons/target';
  import Settings from 'lucide-svelte/icons/settings';
  import ListChecks from 'lucide-svelte/icons/list-checks';
  import Workflow from 'lucide-svelte/icons/workflow';
  import { goalDisplayStore } from '$lib/stores/goal-display.svelte';
  import type { ComposerChecklists } from './checklists.svelte';

  let {
    disabled = false,
    checklists,
    onOpenSettings,
    onOpenWorkflows,
  }: {
    disabled?: boolean;
    checklists: ComposerChecklists;
    onOpenSettings?: (
      section?: 'advanced' | 'agent' | 'voice',
      agentSection?: 'permissions',
    ) => void;
    onOpenWorkflows?: () => void;
  } = $props();

  let open = $state(false);

  function handleClickOutside(e: MouseEvent) {
    if (!(e.target as HTMLElement).closest('.more-actions-picker')) open = false;
  }
</script>

<svelte:window onclick={handleClickOutside} />

<div class="relative more-actions-picker">
  <button
    type="button"
    class="flex items-center justify-center w-8 h-8 rounded-lg transition-colors hover:bg-[var(--color-surface-3)] disabled:opacity-40 disabled:cursor-not-allowed"
    style="color: var(--color-text-muted);"
    onclick={() => (open = !open)}
    {disabled}
    aria-label="More composer actions"
    aria-haspopup="menu"
    aria-expanded={open}
    title="More actions"><Plus size={16} /></button
  >
  {#if open}
    <div
      role="menu"
      class="absolute bottom-full right-0 mb-1 w-48 rounded-lg border shadow-xl z-50 overflow-hidden"
      style="background: var(--color-surface-2); border-color: var(--color-border);"
    >
      {#if goalDisplayStore.composer}<button
          type="button"
          class="flex w-full items-center gap-2 px-3 py-2 text-left text-xs hover:bg-[var(--color-surface-3)]"
          style="color: var(--color-text-primary);"
          onclick={() => {
            open = false;
            queueMicrotask(() =>
              window.dispatchEvent(
                new CustomEvent('kory:goal-action', { detail: 'goal_create' }),
              ),
            );
          }}><Target size={14} /> Create verified goal</button
        >
        <button
          type="button"
          class="flex w-full items-center gap-2 px-3 py-2 text-left text-xs hover:bg-[var(--color-surface-3)]"
          style="color: var(--color-text-primary);"
          onclick={() => {
            open = false;
            onOpenSettings?.('advanced');
          }}><Settings size={14} /> Goal settings</button
        >{/if}
      <button
        type="button"
        role="menuitem"
        class="flex w-full items-center gap-2 px-3 py-2 text-left text-xs hover:bg-[var(--color-surface-3)]"
        style="color: var(--color-text-primary);"
        onclick={() => {
          open = false;
          checklists.open = true;
        }}
      >
        <ListChecks size={14} />
        {checklists.activeCount > 0 ? 'Checklists' : 'New checklist'}
      </button>
      <button
        type="button"
        class="flex w-full items-center gap-2 px-3 py-2 text-left text-xs hover:bg-[var(--color-surface-3)]"
        style="color: var(--color-text-primary);"
        onclick={() => {
          open = false;
          onOpenWorkflows?.();
        }}><Workflow size={14} /> Attach workflow</button
      >
    </div>
  {/if}
</div>
