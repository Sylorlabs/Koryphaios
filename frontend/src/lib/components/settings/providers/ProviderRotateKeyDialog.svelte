<script lang="ts">
  import { tick } from 'svelte';
  import { providersStore } from '$lib/stores/providers.svelte';
  import { providersPane } from './providers-pane-state.svelte';
  import SecretVisibilityToggle from '../SecretVisibilityToggle.svelte';

  $effect(() => {
    if (providersPane.showRotateDialog) {
      void tick().then(() => providersPane.rotateKeyInput?.focus());
    }
  });
</script>

{#if providersPane.showRotateDialog && providersPane.rotateProvider}
  {@const rotateProvider = providersPane.rotateProvider}
  <div
    class="fixed inset-0 bg-black/80 flex items-center justify-center z-[var(--z-modal)] p-4 backdrop-blur-sm"
  >
    <div
      class="bg-[var(--color-surface-1)] rounded-3xl p-8 w-full max-w-md border border-[var(--color-border)] shadow-2xl"
    >
      <h3 class="text-xl font-black mb-2 text-[var(--color-text-primary)]">Rotate API Key</h3>
      <p class="text-xs text-[var(--color-text-muted)] mb-6">
        Enter a new key for {providersStore.getProviderDisplayLabel(rotateProvider.name)}. Your
        previous key will be immediately discarded.
      </p>
      <div class="relative mb-6">
        <input
          bind:this={providersPane.rotateKeyInput}
          type={providersPane.secretInputType('rotate-key')}
          bind:value={providersPane.newKeyValue}
          placeholder="sk-..."
          class="input w-full pr-12 text-base py-3 font-mono"
        />
        <SecretVisibilityToggle
          visible={providersPane.visibleSecrets['rotate-key'] === true}
          label={providersPane.visibleSecrets['rotate-key']
            ? 'Hide replacement API key'
            : 'Show replacement API key'}
          ontoggle={() => providersPane.toggleSecretVisibility('rotate-key')}
        />
      </div>
      <div class="flex justify-end gap-3">
        <button
          type="button"
          onclick={providersPane.cancelRotateKey}
          class="px-6 py-2.5 text-xs font-bold rounded-xl bg-[var(--color-surface-3)] hover:bg-[var(--color-surface-4)] transition-colors"
          >Cancel</button
        >
        <button
          type="button"
          onclick={providersPane.confirmRotateKey}
          class="btn btn-primary px-8 py-2.5 text-xs font-bold rounded-xl shadow-lg shadow-[var(--color-accent)]/20"
          >Rotate Key</button
        >
      </div>
    </div>
  </div>
{/if}
