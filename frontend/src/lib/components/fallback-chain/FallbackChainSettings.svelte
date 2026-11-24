<script lang="ts">
  /**
   * Settings → Agent: the project's fallback chains. `Default` applies to every
   * agent without its own chain; Manager, Worker and Critic override it for
   * that role. A chat's own chain (set from the composer) overrides both.
   */
  import { onMount } from 'svelte';
  import Route from 'lucide-svelte/icons/route';
  import { FALLBACK_CHAIN_ROLES, type FallbackChainRole } from '@koryphaios/shared';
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

  onMount(() => {
    void fallbackChainStore.loadRoleChains();
  });
</script>

<section class="space-y-4 border-t border-[var(--color-border)] p-5" id="agent-fallback-chains" data-testid="fallback-settings">
  <div class="space-y-1">
    <h4 class="flex items-center gap-2 text-sm font-semibold text-[var(--color-text-primary)]">
      <Route size={16} class="text-[var(--color-accent)]" />
      Fallback chains
    </h4>
    <p class="text-xs text-[var(--color-text-muted)]">
      When a model runs out of usage, is rate limited, errors or times out, the turn continues on
      the next model in the chain. A chat's own chain, set from the composer, overrides these.
    </p>
  </div>

  {#if fallbackChainStore.roleError}
    <p class="text-xs text-[var(--color-error)]" role="alert">{fallbackChainStore.roleError}</p>
  {/if}

  <div class="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Fallback chain role">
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

  <div class="fallback-settings-editor">
    {#key role}
      <FallbackChainEditor
        chain={fallbackChainStore.roleChain(role)}
        {options}
        hint={ROLE_META[role].hint}
        triggersExpanded
        onSave={(chain) => fallbackChainStore.saveRoleChain(role, chain)}
        onClear={fallbackChainStore.roleChain(role)
          ? () => fallbackChainStore.saveRoleChain(role, null)
          : undefined}
        clearLabel="Remove chain"
      />
    {/key}
  </div>
</section>

<style>
  .fallback-role-tab {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    border: 1px solid var(--color-border);
    border-radius: 999px;
    background: var(--color-surface-2);
    padding: 0.25rem 0.75rem;
    color: var(--color-text-secondary);
    font-size: 12px;
    font-weight: 500;
  }
  .fallback-role-tab.active {
    border-color: var(--color-accent);
    background: color-mix(in srgb, var(--color-accent) 12%, var(--color-surface-2));
    color: var(--color-accent);
  }
  .fallback-role-tab-count {
    color: var(--color-text-muted);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
  }
  .fallback-settings-editor {
    overflow: hidden;
    border: 1px solid var(--color-border);
    border-radius: 0.75rem;
    background: var(--color-surface-2);
  }
</style>
