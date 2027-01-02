<script lang="ts">
  import { providersStore } from '$lib/stores/providers.svelte';
  import { providersPane } from './providers-pane-state.svelte';
  import X from 'lucide-svelte/icons/x';
</script>

{#if providersPane.showAccountManageDialog && providersPane.managingAccountProvider && providersPane.managingAccountId}
  <div
    class="fixed inset-0 z-[101] flex items-center justify-center p-4 bg-black/70 backdrop-blur-md"
  >
    <div
      class="w-full max-w-md rounded-2xl border p-5 shadow-2xl"
      style="background: var(--color-surface-1); border-color: var(--color-border);"
    >
      <div class="flex items-center justify-between gap-3">
        <div>
          <h3 class="text-base font-semibold text-[var(--color-text-primary)]">Saved Account</h3>
          <p class="text-xs text-[var(--color-text-muted)]">
            {providersStore.getProviderDisplayLabel(providersPane.managingAccountProvider)}
          </p>
        </div>
        <button
          type="button"
          class="rounded-lg p-2 hover:bg-[var(--color-surface-3)]"
          onclick={() => (providersPane.showAccountManageDialog = false)}
          aria-label="Close"
        >
          <X size={16} />
        </button>
      </div>
      <div class="mt-4 space-y-3">
        <div>
          <label class="settings-field-label" for="manage-account-label">Profile name</label>
          <input
            id="manage-account-label"
            type="text"
            bind:value={providersPane.managingAccountLabel}
            class="input mt-1 w-full text-sm"
          />
        </div>
        <div
          class="rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-0)]/70 p-3"
        >
          <div class="text-xs font-semibold text-[var(--color-text-primary)]">
            {providersPane.managingAccountLabel || 'Unnamed profile'}
          </div>
          <div class="mt-1 text-[11px] text-[var(--color-text-muted)]">
            This name identifies the account when switching. Model management opens the provider
            model selector.
          </div>
        </div>
      </div>
      <div class="mt-5 flex gap-2">
        <button type="button" class="btn btn-secondary flex-1" onclick={providersPane.manageAccountModels}
          >Manage Models</button
        >
        <button
          type="button"
          class="btn btn-primary flex-1"
          onclick={() => void providersPane.saveAccountProfileLabelFromDialog()}
          disabled={providersPane.managingAccountSaving}
        >
          {providersPane.managingAccountSaving ? 'Saving...' : 'Save Name'}
        </button>
      </div>
    </div>
  </div>
{/if}
