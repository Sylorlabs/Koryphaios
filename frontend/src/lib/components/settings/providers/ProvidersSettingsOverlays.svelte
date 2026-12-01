<script lang="ts">
  /**
   * Modal overlays owned by the Providers settings pane: rotate-key, model
   * selector, custom-icon editor/context menu, delete confirmation and the
   * saved-account manager. Rendered at the drawer root (outside the scroll
   * pane) exactly like the previous drawer-level dialogs.
   */
  import { providersStore } from '$lib/stores/providers.svelte';
  import { providersPane } from './providers-pane-state.svelte';
  import ConfirmDialog from '../../ConfirmDialog.svelte';
  import ModelSelectionDialog from '../../ModelSelectionDialog.svelte';
  import ProviderIconContextMenu from '../../ProviderIconContextMenu.svelte';
  import ProviderRotateKeyDialog from './ProviderRotateKeyDialog.svelte';
  import ProviderIconEditorDialog from './ProviderIconEditorDialog.svelte';
  import ProviderAccountDialog from './ProviderAccountDialog.svelte';
</script>

<ProviderRotateKeyDialog />

{#if providersPane.showModelSelector && providersPane.selectorTarget}
  {#key providersPane.selectorTarget.name}
    <ModelSelectionDialog
      providerName={providersPane.selectorTarget.name}
      availableModels={providersPane.selectorTarget.allAvailableModels}
      selectedModels={providersPane.selectorTarget.selectedModels}
      emptyMessage={providersPane.selectorTarget.emptyMessage}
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
