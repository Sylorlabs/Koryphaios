<script lang="ts">
  import { providersStore } from '$lib/stores/providers.svelte';
  import { providersPane } from './providers-pane-state.svelte';
  import CustomProviderIconEditor from '../CustomProviderIconEditor.svelte';
  import type { CustomProviderIconShape } from '../custom-provider-icon';
  import AlertTriangle from 'lucide-svelte/icons/alert-triangle';
  import X from 'lucide-svelte/icons/x';
</script>

{#if providersPane.customIconEditorTarget}
  {@const customIconEditorTarget = providersPane.customIconEditorTarget}
  {@const currentIcon = providersStore.getCustomProviderIcon(customIconEditorTarget.id)}
  <div
    class="fixed inset-0 z-[110] flex items-center justify-center overflow-y-auto bg-black/70 p-4 backdrop-blur-md"
    role="presentation"
    onclick={(event) => event.currentTarget === event.target && providersPane.closeCustomIconEditor()}
    onkeydown={(event) => event.key === 'Escape' && providersPane.closeCustomIconEditor()}
  >
    <div
      class="my-auto w-full max-w-md rounded-2xl border border-[var(--color-border)] bg-[var(--color-surface-1)] p-5 shadow-2xl"
      role="dialog"
      aria-modal="true"
      aria-labelledby="custom-provider-icon-dialog-title"
    >
      <div class="mb-4 flex items-start justify-between gap-4">
        <div>
          <h3
            id="custom-provider-icon-dialog-title"
            class="text-base font-semibold text-[var(--color-text-primary)]"
          >
            {customIconEditorTarget.label} icon
          </h3>
          <p class="mt-1 text-xs leading-relaxed text-[var(--color-text-muted)]">
            Frame exactly what should appear throughout Koryphaios. The original image is never
            stored.
          </p>
        </div>
        <button
          type="button"
          onclick={providersPane.closeCustomIconEditor}
          disabled={providersPane.customIconSaving}
          class="rounded-lg p-2 text-[var(--color-text-muted)] transition-colors hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]/60 disabled:opacity-50"
          aria-label="Close custom icon editor"
        >
          <X size={17} />
        </button>
      </div>

      <CustomProviderIconEditor
        id={`custom-provider-icon-${customIconEditorTarget.id}`}
        existingIconUrl={currentIcon?.url ?? null}
        initialShape={(currentIcon?.shape ?? 'rounded-square') as CustomProviderIconShape}
        disabled={providersPane.customIconSaving}
        onchange={(selection) => {
          providersPane.customIconDraft = selection;
          providersPane.customIconEditorError = '';
        }}
        onerror={(message) => (providersPane.customIconEditorError = message)}
      />

      {#if providersPane.customIconEditorError}
        <div
          role="alert"
          class="mt-3 flex items-start gap-2 rounded-xl border border-[var(--color-error)]/40 bg-[var(--color-error-bg)] px-3 py-2.5 text-xs text-[var(--color-error)]"
        >
          <AlertTriangle size={14} class="mt-0.5 shrink-0" />
          <span>{providersPane.customIconEditorError}</span>
        </div>
      {/if}

      <div class="mt-4 flex justify-end gap-2">
        <button
          type="button"
          onclick={providersPane.closeCustomIconEditor}
          disabled={providersPane.customIconSaving}
          class="btn btn-secondary px-4 py-2 text-xs">Cancel</button
        >
        <button
          type="button"
          onclick={providersPane.persistCustomIconDraft}
          disabled={providersPane.customIconSaving || providersPane.customIconDraft === undefined}
          class="btn btn-primary px-4 py-2 text-xs"
        >
          {providersPane.customIconSaving
            ? 'Saving…'
            : providersPane.customIconDraft === null
              ? 'Remove icon'
              : 'Save icon'}
        </button>
      </div>
    </div>
  </div>
{/if}
