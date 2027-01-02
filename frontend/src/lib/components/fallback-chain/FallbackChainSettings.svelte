<script lang="ts">
  /**
   * Settings → Agent: the project's fallback chains. `Default` applies to every
   * agent without its own chain; Manager, Worker and Critic override it for
   * that role. A chat's own chain (set from the composer) overrides both.
   */
  import { onMount } from 'svelte';
  import Route from 'lucide-svelte/icons/route';
  import {
    FALLBACK_CHAIN_ROLES,
    type FallbackChain,
    type FallbackChainRole,
  } from '@koryphaios/shared';
  import FallbackChainEditor from './FallbackChainEditor.svelte';
  import { fallbackChainStore } from '$lib/stores/fallback-chain.svelte';
  import { providersStore } from '$lib/stores/providers.svelte';
  import { buildModelPickerOptions } from '$lib/utils/model-picker-options';

  const ROLE_META: Record<FallbackChainRole, { label: string; hint: string }> = {
    default: { label: 'Default', hint: 'Every chat and agent without its own chain.' },
    manager: { label: 'Manager', hint: 'The main chat agent. Overrides Default.' },
    worker: { label: 'Worker', hint: 'Delegated worker agents. Overrides Default.' },
    critic: { label: 'Critic', hint: 'The Critic reviewer. Overrides Default.' },
  };

  let role = $state<FallbackChainRole>('default');
  const options = $derived(buildModelPickerOptions(providersStore.statusList ?? []));

  /** Fixed to one role, so a late save cannot land on the tab opened next. */
  const saveTo = (target: FallbackChainRole) => (chain: FallbackChain) =>
    fallbackChainStore.saveRoleChain(target, chain);

  onMount(() => {
    void fallbackChainStore.loadRoleChains();
  });
</script>

<section class="fallback-settings" id="agent-fallback-chains" data-testid="fallback-settings">
  <div class="fallback-settings-header">
    <div class="space-y-1">
      <h4 class="flex items-center gap-2 text-sm font-semibold text-[var(--color-text-primary)]">
        <Route size={16} class="text-[var(--color-accent)]" />
        Fallback chains
      </h4>
      <p class="text-xs text-[var(--color-text-muted)]">
        Continue on the next model when the current one fails or reaches a limit. A chat’s fallback
        chain takes precedence.
      </p>
    </div>
    <div class="fallback-role-tabs" role="radiogroup" aria-label="Fallback chain role">
      {#each FALLBACK_CHAIN_ROLES as item (item)}
        {@const saved = fallbackChainStore.roleChain(item)}
        <button
          type="button"
          role="radio"
          aria-checked={role === item}
          class="fallback-role-tab"
          class:active={role === item}
          onclick={() => (role = item)}
        >
          {ROLE_META[item].label}
          <span class="fallback-role-tab-count">{saved ? saved.steps.length : '—'}</span>
        </button>
      {/each}
    </div>
  </div>

  {#if fallbackChainStore.roleError}
    <p class="text-xs text-[var(--color-error)]" role="alert">{fallbackChainStore.roleError}</p>
  {/if}

  <div class="fallback-settings-editor">
    {#key role}
      <FallbackChainEditor
        chain={fallbackChainStore.roleChain(role)}
        {options}
        hint={ROLE_META[role].hint}
        triggersExpanded
        onSave={saveTo(role)}
        onClear={fallbackChainStore.roleChain(role)
          ? () => fallbackChainStore.saveRoleChain(role, null)
          : undefined}
        clearLabel="Remove chain"
      />
    {/key}
  </div>
</section>

<style>
  .fallback-settings {
    display: grid;
    gap: 0.75rem;
    padding: 0.85rem var(--agent-row-inset, 1.25rem);
  }
  .fallback-settings-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 1rem;
  }
  .fallback-settings-header > :first-child {
    flex: 1 1 19rem;
  }
  .fallback-role-tabs {
    display: flex;
    flex-wrap: wrap;
    justify-content: end;
    gap: 0.375rem;
    margin-inline-start: auto;
  }
  .fallback-role-tab {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    border-radius: 0.4rem;
    padding: 0.3rem 0.65rem;
    color: var(--color-text-muted);
    font-size: 12px;
    font-weight: 500;
  }
  .fallback-role-tab.active {
    background: var(--color-surface-3);
    color: var(--color-text-primary);
  }
  .fallback-role-tab-count {
    color: var(--color-text-muted);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
  }
  .fallback-settings-editor {
    overflow: hidden;
    border-radius: 0.6rem;
    background: var(--color-surface-2);
  }
</style>
