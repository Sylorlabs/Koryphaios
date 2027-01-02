<script lang="ts">
  /**
   * Providers & models settings pane: search, category filter, detected-CLI
   * summary, the custom-provider form, the provider card list and the agent
   * registry. Feature state lives in `providersPane` so it survives drawer
   * close/reopen; dialogs render in `ProvidersSettingsOverlays`.
   */
  import { onDestroy } from 'svelte';
  import { providersStore } from '$lib/stores/providers.svelte';
  import { providersPane } from './providers-pane-state.svelte';
  import {
    PROVIDER_CATEGORIES,
    PROVIDER_SKELETON_ROWS,
    type ProviderCategory,
  } from './provider-pane-utils';
  import { shouldRemaskSecrets } from '$lib/utils/secret-visibility';
  import { visibleInterval } from '$lib/utils/visible-interval';
  import SettingsPage from '../SettingsPage.svelte';
  import DetectedCliSummary from './DetectedCliSummary.svelte';
  import CustomProviderForm from './CustomProviderForm.svelte';
  import ProviderCard from './ProviderCard.svelte';
  import AgentRegistrySettings from '../AgentRegistrySettings.svelte';
  import {settingsShell} from '../settings-shell-state.svelte';
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import Search from 'lucide-svelte/icons/search';

  interface Props {
    open: boolean;
    active: boolean;
    description?: string | undefined;
  }

  let { open, active, description = undefined }: Props = $props();

  const acpView=$derived(settingsShell.providersView==='acp');
  let acpVisited=$state(false);
  $effect(()=>{if(open&&active&&acpView){acpVisited=true;providersPane.resetSecrets();}});
  function selectCategory(category: ProviderCategory) {
    if (category === 'acp') {
      settingsShell.selectProvidersView('acp');
      return;
    }
    providersPane.providerCategory = category;
    settingsShell.selectProvidersView('catalog');
  }

  // Secret reveal state is transient UI state: crossing the drawer boundary
  // re-masks every value, including unsaved drafts that remain in their inputs.
  let wasOpen = false;
  $effect(() => {
    if (shouldRemaskSecrets(open, wasOpen)) providersPane.resetSecrets();
    wasOpen = open;
  });

  // Load the provider catalog the first time the pane is activated; the flag
  // resets when the pane unmounts so a reopened drawer re-checks providers.
  $effect(() => {
    if (!open) return;
    if (active && !acpView) {
      if (!providersPane.providersLoadAttempted) {
        providersPane.providersLoadAttempted = true;
        void providersPane.loadProviderSection();
      }
    } else {
      providersPane.providersLoadAttempted = false;
    }
  });

  onDestroy(() => {
    providersPane.providersLoadAttempted = false;
  });

  $effect(() => {
    if (!open) return;
    if (active && !acpView && providersPane.expandedProvider === 'bedrock') {
      void providersStore.refreshAwsScanAndStatus('bedrock');
    }
  });

  // The balance rows are fetched lazily on card expansion rather than inside
  // loadProviderSection: a throw in an upstream loader there must never starve
  // this fetch, and expanding is exactly when the balance is visible. Keep
  // polling while the card is open — a one-shot read made the provider card
  // disagree with the live account after the daily pool or wallet changed.
  $effect(() => {
    if (!open || !active || acpView || providersPane.expandedProvider !== 'freebuff') return;
    void providersPane.loadFreebuffAccountRows();
    return visibleInterval(() => void providersPane.loadFreebuffAccountRows(), 15_000);
  });

  $effect(() => {
    if (open && active && !acpView && providersPane.expandedProvider && !providersPane.expandedProvider.startsWith('acp:')) {
      void providersStore.loadProviderAccounts(providersPane.expandedProvider);
    }
  });

  $effect(() => {
    const request = providersStore.accountManagerRequest;
    if (!request) return;
    if(request.provider.startsWith('acp:')){providersStore.clearAccountManagerRequest();settingsShell.selectProvidersView('acp');return;}
    settingsShell.selectProvidersView('catalog');
    providersPane.managingAccountProvider = request.provider;
    providersPane.managingAccountId = request.account.id;
    providersPane.managingAccountLabel = request.account.label;
    providersPane.showAccountManageDialog = true;
    providersStore.clearAccountManagerRequest();
  });

  $effect(() => {
    const status = providersStore.modelSelectorRequest;
    if (!status) return;
    settingsShell.selectProvidersView('catalog');
    providersPane.expandedProvider = status.name;
    providersPane.selectorTarget = status;
    providersPane.showModelSelector = true;
    providersStore.clearModelSelectorRequest();
  });
</script>

<SettingsPage width="wide" title="Providers & models" {description}>
  {#snippet actions()}
    {#if acpView}
      <button type="button" class="rounded-md px-2.5 py-1.5 text-xs font-medium text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-3)]" onclick={() => selectCategory('all')}>All providers</button>
    {:else}
    <button
      type="button"
      class="inline-flex shrink-0 items-center gap-1.5 rounded-md border border-[var(--color-border)] px-2.5 py-1.5 text-xs text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text-primary)]"
      title="Refresh providers and detected CLIs"
      aria-label="Refresh providers and detected CLIs"
      onclick={providersPane.refreshProviderSection}
    >
      <RefreshCw size={12} />
      Refresh
    </button>
    {/if}
  {/snippet}
    <div class="flex flex-wrap gap-2" role="group" aria-label="Provider category">
      {#each PROVIDER_CATEGORIES as category (category.id)}
        <button
          type="button"
          class="rounded-full border px-3 py-1.5 text-xs font-medium transition-colors {(acpView ? category.id === 'acp' : providersPane.providerCategory === category.id)
            ? 'border-[var(--color-accent)] bg-[var(--color-accent)]/12 text-[var(--color-text-primary)]'
            : 'border-[var(--color-border)] text-[var(--color-text-muted)] hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text-secondary)]'}"
          aria-pressed={acpView ? category.id === 'acp' : providersPane.providerCategory === category.id}
          onclick={() => selectCategory(category.id)}
        >
          {category.label}
        </button>
      {/each}
    </div>
  {#if acpVisited || (open&&active&&acpView)}
    <div hidden={!acpView}><AgentRegistrySettings active={open&&active&&acpView}/></div>
  {/if}
  <div class="space-y-4" hidden={acpView}>
    <div class="relative">
      <Search
        size={14}
        class="absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
        style="color: var(--color-text-muted);"
      />
      <input
        type="text"
        aria-label="Search providers"
        placeholder="Search providers…"
        bind:value={providersPane.providerSearchQuery}
        class="input w-full py-2 text-sm"
        style="padding-left: 2.75rem;"
      />
    </div>



    {#if providersPane.showDetectedCliSummary}
      <DetectedCliSummary />
    {/if}

    <CustomProviderForm onOpenAcp={() => selectCategory('acp')} />

    {#if providersPane.providerSearchQuery.trim()}
      <div class="text-xs text-[var(--color-text-muted)]">
        {providersPane.filteredProviderList.length} provider{providersPane.filteredProviderList
          .length === 1
          ? ''
          : 's'} matching "{providersPane.providerSearchQuery.trim()}"
      </div>
    {/if}

    {#if providersPane.filteredProviderList.length === 0}
      {#if providersPane.providersLoading}
        <!-- Placeholders hold the pane's shape while the catalog loads so
         the list does not appear as a sudden content jump. -->
        <div
          class="divide-y divide-[var(--color-border)] border-y border-[var(--color-border)]"
          aria-hidden="true"
        >
          {#each PROVIDER_SKELETON_ROWS as index (index)}
            <div class="flex min-h-12 items-center gap-3 px-2 py-2">
              <div
                class="h-5 w-5 shrink-0 animate-pulse rounded-md bg-[var(--color-surface-3)]"
              ></div>
              <div class="min-w-0 flex-1">
                <div
                  class="h-3 animate-pulse rounded bg-[var(--color-surface-3)]"
                  style="width: {140 + ((index * 37) % 90)}px;"
                ></div>
                <div
                  class="mt-2 h-2 animate-pulse rounded bg-[var(--color-surface-3)] opacity-70"
                  style="width: {200 + ((index * 53) % 120)}px;"
                ></div>
              </div>
              <div
                class="h-6 w-16 shrink-0 animate-pulse rounded-full bg-[var(--color-surface-3)]"
              ></div>
            </div>
          {/each}
        </div>
        <p class="pt-3 text-xs text-[var(--color-text-muted)]">Loading providers…</p>
      {:else}
        <div
          class="rounded-xl border border-[var(--color-border)] p-5 text-center bg-[var(--color-surface-1)]"
        >
          <Search
            size={24}
            class="mx-auto mb-3 opacity-40"
            style="color: var(--color-text-muted);"
          />
          <p class="text-sm text-[var(--color-text-secondary)] mb-1">No providers found</p>
          <p class="text-xs text-[var(--color-text-muted)]">
            {#if providersPane.providerSearchQuery.trim()}
              Try a different search term or clear the filter.
            {:else}
              No providers in the "{PROVIDER_CATEGORIES.find(
                (c) => c.id === providersPane.providerCategory,
              )?.label ?? providersPane.providerCategory}" category. Try switching to "All" or add
              a custom provider.
            {/if}
          </p>
        </div>
      {/if}
    {:else}
      <div class="divide-y divide-[var(--color-border)] border-y border-[var(--color-border)]">
        {#each providersPane.filteredProviderList as prov (prov.key)}
          <ProviderCard {prov} />
        {/each}
      </div>
    {/if}
  </div>
</SettingsPage>
