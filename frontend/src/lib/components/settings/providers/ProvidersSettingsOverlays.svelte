<script lang="ts">
  /**
   * Modal overlays owned by the Providers settings pane: rotate-key, model
   * selector, custom-icon editor/context menu, delete confirmation and the
   * saved-account manager. Rendered at the drawer root (outside the scroll
   * pane) exactly like the previous drawer-level dialogs.
   */
  import { providersStore } from '$lib/stores/providers.svelte';
  import { modelSelectorTarget } from './provider-pane-utils';
  import { providersPane } from './providers-pane-state.svelte';
  import ConfirmDialog from '../../ConfirmDialog.svelte';
  import ModelSelectionDialog from '../../ModelSelectionDialog.svelte';
  import ProviderIconContextMenu from '../../ProviderIconContextMenu.svelte';
  import ProviderRotateKeyDialog from './ProviderRotateKeyDialog.svelte';
  import ProviderIconEditorDialog from './ProviderIconEditorDialog.svelte';
  import ProviderAccountDialog from './ProviderAccountDialog.svelte';

  // Keep the dialog's draft across catalog changes on the same account.
  // Switching accounts must start a new draft against that account's list.
  const selector = $derived.by(() => {
    const target = providersPane.selectorTarget;
    if (!providersPane.showModelSelector || !target) return null;
    const latest = providersStore.getProviderStatus(target.name);
    return latest?.enabled
      ? modelSelectorTarget(latest)
      : { ...target, allAvailableModels: [], emptyMessage: 'This provider is unavailable.' };
  });
</script>

<ProviderRotateKeyDialog />

{#if selector}
  {#key JSON.stringify([selector.name, selector.activeAccountId])}
    <ModelSelectionDialog
      providerName={selector.name}
      availableModels={selector.allAvailableModels}
      selectedModels={selector.selectedModels}
      emptyMessage={selector.emptyMessage}
      onSave={providersPane.saveSelectedModels}
      onClose={() => {
        providersPane.showModelSelector = false;
        providersPane.selectorTarget = null;
      }}
    />
  {/key}
{/if}

{#if providersPane.providerIconContextMenu}
  {@const contextMenu = providersPane.providerIconContextMenu}
  <ProviderIconContextMenu
    id={contextMenu.id}
    providerLabel={contextMenu.providerLabel}
    hasCustomIcon={contextMenu.hasCustomIcon}
    x={contextMenu.x}
    y={contextMenu.y}
    returnFocus={contextMenu.returnFocus}
    onedit={() =>
      providersPane.editProviderIconFromContextMenu(contextMenu.providerKey, contextMenu.providerLabel)}
    onremove={() => void providersPane.removeProviderIconFromContextMenu(contextMenu.providerKey)}
    onsettings={() => providersPane.openProviderSettingsFromContextMenu(contextMenu.providerKey)}
    onclose={providersPane.closeProviderIconContextMenu}
  />
{/if}

<ProviderIconEditorDialog />

{#if providersPane.pendingDeleteProvider}
  <ConfirmDialog
    open={true}
    title="Delete custom provider"
    message={'Remove "' +
      providersPane.pendingDeleteProvider.label +
      '" from your provider list? This cannot be undone.'}
    variant="danger"
    confirmLabel="Delete"
    onConfirm={providersPane.confirmDeleteCustomProvider}
    onCancel={() => (providersPane.pendingDeleteProvider = null)}
  />
{/if}

<ProviderAccountDialog />
