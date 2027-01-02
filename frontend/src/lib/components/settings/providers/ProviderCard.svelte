<script lang="ts">
  import { providersStore, type ProviderListItem } from '$lib/stores/providers.svelte';
  import { providersPane } from './providers-pane-state.svelte';
  import {
    CAPABILITY_SURFACE_LABELS,
    capabilityKinds,
    deploymentDescription,
    deploymentLabel,
    isCliExecutionProvider,
    isDesktopAppProvider,
  } from './provider-pane-utils';
  import ProviderIcon from '../../icons/ProviderIcon.svelte';
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import ImagePlus from 'lucide-svelte/icons/image-plus';
  import ProviderActionLabel from './ProviderActionLabel.svelte';
  import ProviderCardExpanded from './ProviderCardExpanded.svelte';

  interface Props {
    prov: ProviderListItem;
  }

  let { prov }: Props = $props();
  const status = $derived(providersStore.getProviderStatus(prov.key));
  const installedCli = $derived(providersPane.installedCliFor(prov.key));
  const deployment = $derived(deploymentDescription(status?.deployment, prov.key));
  const badge = $derived(deploymentLabel(status?.deployment, prov.key));
  const expanded = $derived(providersPane.expandedProvider === prov.key);
</script>

<div class="flex flex-col">
  <div class="provider-row-header">
    <button
      type="button"
      onclick={() =>
        (providersPane.expandedProvider = providersPane.expandedProvider === prov.key
          ? null
          : prov.key)}
      oncontextmenu={prov.key.startsWith('custom:')
        ? (event) =>
            providersPane.openProviderIconContextMenu(
              event,
              prov.key,
              status?.label ?? prov.label,
              event.currentTarget as HTMLElement,
            )
        : undefined}
      onkeydown={prov.key.startsWith('custom:')
        ? (event) =>
            providersPane.openProviderIconContextMenuFromKeyboard(
              event,
              prov.key,
              status?.label ?? prov.label,
            )
        : undefined}
      class="provider-row-toggle group flex min-h-12 min-w-0 flex-1 items-center justify-between gap-3 rounded-md px-2 py-2 text-left"
      aria-expanded={expanded}
      aria-controls={`provider-details-${prov.key}`}
    >
      <div class="flex min-w-0 items-center gap-3">
        <div class="flex h-5 w-5 shrink-0 items-center justify-center overflow-hidden">
          <ProviderIcon
            provider={prov.key}
            size={20}
            class="w-full h-full"
            oncontextmenu={prov.key.startsWith('custom:')
              ? (event) =>
                  providersPane.openProviderIconContextMenu(
                    event,
                    prov.key,
                    status?.label ?? prov.label,
                    event.currentTarget as HTMLElement,
                  )
              : undefined}
          />
        </div>
        <div class="min-w-0">
          <div class="flex min-w-0 items-center gap-2">
            <span
              class="block truncate text-sm font-semibold text-[var(--color-text-primary)]"
              title={status?.label ?? prov.label}
              >{status?.label ?? prov.label}</span
            >
            {#if (isCliExecutionProvider(prov.key) || isDesktopAppProvider(prov.key) || prov.key.startsWith('acp:')) && badge}
              <span
                class="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--color-success-bg)] px-1.5 py-px text-[11px] font-medium text-[var(--color-success)]"
                >{badge}</span
              >
            {/if}
          </div>
          <p
            class="line-clamp-2 text-xs leading-5 text-[var(--color-text-muted)] group-hover:text-[var(--color-text-secondary)]"
          >
            {#if status?.configurationBlocked}
              Unavailable in this build
            {:else if status?.connectionState === 'verified'}
              {@const selectedCount = status.models?.length ?? 0}
              {@const availableCount = status.allAvailableModels?.length ?? 0}
              Connected{availableCount > 0
                ? ` · ${selectedCount}/${availableCount} models enabled`
                : ''}{status.autoDetectedSource
                ? ` · auto-detected (${status.autoDetectedSource})`
                : ''}
            {:else if status?.enabled && status?.offlineReason}
              Offline · {status.offlineReason}
            {:else if status?.connectionState === 'failed'}
              Connection failed
            {:else if status?.connectionState === 'detected' && status?.verificationScope === 'catalog' && prov.key.startsWith('custom:')}
              {@const selectedCount = status.models?.length ?? 0}
              {@const availableCount = status.allAvailableModels?.length ?? 0}
              Connected{availableCount > 0
                ? ` · ${selectedCount}/${availableCount} models enabled`
                : ''}
            {:else if status?.connectionState === 'detected' && status?.verificationScope === 'catalog'}
              Catalog access detected · inference unverified
            {:else if installedCli}
              Found on system · not connected
            {:else if status?.credentialDetected ?? status?.authenticated}
              Configuration saved · not connected
            {:else if deployment}
              {deployment}
            {:else}
              Not configured
            {/if}
          </p>
          {#if capabilityKinds(prov.key).length > 0}
            <div class="mt-1 flex flex-wrap items-center gap-1">
              {#each capabilityKinds(prov.key) as kind (kind)}
                <span
                  class="rounded-full bg-[var(--color-surface-3)] px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-[var(--color-text-muted)]"
                >
                  {CAPABILITY_SURFACE_LABELS[kind] ?? kind}
                </span>
              {/each}
              <span
                class="text-[11px] text-[var(--color-text-muted)]"
                title="This provider has no chat-completions endpoint. Its key powers the surfaces above, and it is deliberately absent from the chat model list."
              >
                · no chat models
              </span>
            </div>
          {/if}
        </div>
      </div>
      <div class="flex shrink-0 items-center gap-2">
        {#if status?.connectionState === 'verified'}
          <div
            class="flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-[var(--color-success-bg)] text-[var(--color-success)] text-xs font-medium"
            title="Connected"
          >
            <span class="w-1 h-1 rounded-full bg-[var(--color-success)]"></span>
            Connected
          </div>
        {:else if status?.enabled && status?.offlineReason}
          <div
            class="flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-[var(--color-warning-bg)] text-[var(--color-warning)] text-xs font-medium"
            title={status.offlineReason}
          >
            <span class="w-1 h-1 rounded-full bg-[var(--color-warning)]"></span>
            Offline
          </div>
        {:else if status?.connectionState === 'failed'}
          <div
            class="flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-[var(--color-error-bg)] text-[var(--color-error)] text-xs font-medium"
            title={status.verificationError ?? 'The last connection attempt failed'}
          >
            <span class="w-1 h-1 rounded-full bg-[var(--color-error)]"></span>
            Failed
          </div>
        {:else if status?.connectionState === 'detected' && status?.verificationScope === 'catalog' && prov.key.startsWith('custom:')}
          <div
            class="flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-[var(--color-success-bg)] text-[var(--color-success)] text-xs font-medium"
            title="Endpoint added and model catalog confirmed. Inference verifies on first use"
          >
            <span class="w-1 h-1 rounded-full bg-[var(--color-success)]"></span>
            Connected
          </div>
        {:else if status?.connectionState === 'detected' && status?.verificationScope === 'catalog'}
          <div
            class="flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-[var(--color-info-bg)] text-[var(--color-info)] text-xs font-medium"
            title="Model catalog access succeeded. Inference is checked on first use"
          >
            <span class="w-1 h-1 rounded-full bg-[var(--color-info)]"></span>
            Catalog
          </div>
        {:else if installedCli}
          <div
            class="flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-[var(--color-warning-bg)] text-[var(--color-warning)] text-xs font-medium"
            title={isDesktopAppProvider(prov.key)
              ? 'Desktop app found on this system but not connected'
              : 'CLI found on this system but not connected'}
          >
            <span class="w-1 h-1 rounded-full bg-[var(--color-warning)]"></span>
            Detected
          </div>
        {:else if status?.credentialDetected ?? status?.authenticated}
          <div
            class="flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-[var(--color-surface-3)] text-[var(--color-text-secondary)] text-xs font-medium"
            title="Configuration is saved but has not been verified"
          >
            <span class="w-1 h-1 rounded-full bg-[var(--color-text-muted)]"></span>
            Configured
          </div>
        {:else}
          <div class="w-2 h-2 rounded-full bg-[var(--color-text-muted)] opacity-50"></div>
        {/if}
        <ChevronDown
          size={15}
          class="text-[var(--color-text-muted)] transition-transform {expanded
            ? 'rotate-180'
            : ''}"
        />
      </div>
    </button>
    {#if prov.key.startsWith('custom:')}
      <button
        type="button"
        class="provider-row-refresh inline-flex shrink-0 items-center justify-center rounded-md px-2 py-1.5 text-xs text-[var(--color-text-muted)] transition-colors hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]/70"
        aria-label={`Provider logo actions for ${status?.label ?? prov.label}`}
        aria-haspopup="menu"
        aria-expanded={providersPane.providerIconContextMenu?.providerKey === prov.key}
        aria-controls={providersPane.providerIconContextMenu?.providerKey === prov.key
          ? providersPane.providerIconContextMenu.id
          : undefined}
        title="Provider logo actions"
        onclick={(event) => {
          event.stopPropagation();
          providersPane.openProviderIconContextMenuAtTrigger(
            event.currentTarget as HTMLElement,
            prov.key,
            status?.label ?? prov.label,
          );
        }}
        oncontextmenu={(event) =>
          providersPane.openProviderIconContextMenu(
            event,
            prov.key,
            status?.label ?? prov.label,
            event.currentTarget as HTMLElement,
          )}
        onkeydown={(event) =>
          providersPane.openProviderIconContextMenuFromKeyboard(
            event,
            prov.key,
            status?.label ?? prov.label,
          )}
      >
        <ImagePlus size={13} />
      </button>
    {/if}
    <!-- Sits outside the row's toggle button: a button nested in a
   button is invalid HTML and unreachable by keyboard. -->
    {#if !prov.key.startsWith('acp:')}
    <button
      type="button"
      class="provider-row-refresh inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1.5 text-xs text-[var(--color-text-muted)] transition-colors hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text-primary)] disabled:opacity-50"
      disabled={providersStore.refreshingProviders[prov.key] === true}
      aria-busy={providersStore.refreshingProviders[prov.key] === true}
      onclick={() => providersStore.refreshProvider(prov.key)}
      title="Re-check this provider and reload its model list"
      aria-label="Re-check {status?.label ?? prov.label} and reload its model list"
    >
      <RefreshCw
        size={12}
        class={providersStore.refreshingProviders[prov.key] === true ? 'animate-spin' : ''}
      />
      <ProviderActionLabel
        busy={providersStore.refreshingProviders[prov.key] === true}
        idle="Refresh"
      />
    </button>
    {/if}
  </div>
  {#if expanded}
    <ProviderCardExpanded {prov} {status} {badge} />
  {/if}
</div>

<style>
  /* The hover highlight belongs to the whole row, so Refresh sits inside it. */
  .provider-row-header {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    border-radius: 0.375rem;
    transition: background-color 150ms ease;
  }
  .provider-row-header:hover {
    background: var(--color-surface-2);
  }
  .provider-row-refresh {
    min-height: 32px;
    margin-right: 4px;
    white-space: nowrap;
  }
  .provider-row-refresh:focus-visible {
    outline: 2px solid var(--color-accent);
    outline-offset: 2px;
  }
  @media (max-width: 640px) {
    .provider-row-header {
      gap: 2px;
    }
    .provider-row-toggle {
      flex-wrap: wrap;
      gap: 4px;
    }
    .provider-row-toggle > div:last-child {
      margin-left: 32px;
    }
    .provider-row-refresh {
      padding-inline: 6px;
    }
  }
</style>
