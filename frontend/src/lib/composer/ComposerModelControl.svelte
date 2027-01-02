<script lang="ts">
  // The composer model control: the trigger button (provider icon + collapsing
  // label) and the dropdown ModelPickerMenu with the composer-specific
  // snippets — vision-only header, empty/no-match help, the fusion
  // lead+sidekick detail, and the freebuff rate trailing.
  // Open state lives in the model-selection composable; outside-click close is
  // handled by the parent via the `model-picker` class.
  import { providersStore } from '$lib/stores/providers.svelte';
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import RefreshCw from 'lucide-svelte/icons/refresh-cw';
  import { isPublicPreview } from '$lib/demo-flags';
  import ProviderIcon from '$lib/components/icons/ProviderIcon.svelte';
  import ModelPickerMenu from '$lib/components/ModelPickerMenu.svelte';
  import { wsStore } from '$lib/stores/websocket.svelte';
  import type { ProviderInfo } from '@koryphaios/shared';
  import type { ModelPickerOption } from '$lib/utils/model-picker-options';
  import type { ModelSelection } from './model-selection.svelte';
  import type { FusionState } from './fusion.svelte';
  import type { Freebuff } from './freebuff.svelte';

  let {
    modelSel,
    selectedModel,
    selectedModelLabel,
    selectedModelShortLabel,
    activeAccountLabel,
    selectedAccounts = {},
    onSelectAccount,
    activatingAccounts = new Set<string>(),
    currentProvider,
    options,
    catalogSize,
    providerLabel,
    freebuff,
    fusion,
    onOpenSettings,
  }: {
    modelSel: ModelSelection;
    selectedModel: string;
    selectedModelLabel: string;
    selectedModelShortLabel: string;
    /** Present only when the active provider has more than one account; shown strictly on hover, never on surface level. */
    activeAccountLabel?: string;
    /** Currently selected account id per provider (falls back to provider.activeAccountId). */
    selectedAccounts?: Record<string, string>;
    onSelectAccount?: (provider: string, accountId: string) => void;
    activatingAccounts?: ReadonlySet<string>;
    currentProvider: string;
    options: ModelPickerOption[];
    catalogSize: number;
    providerLabel: (provider: string) => string;
    freebuff: Freebuff;
    fusion: FusionState;
    onOpenSettings?: () => void;
  } = $props();

  const modelTooltip = $derived(
    selectedModel
      ? activeAccountLabel
        ? `${activeAccountLabel} · Model: ${selectedModelLabel}`
        : `Model: ${selectedModelLabel}`
      : 'Select model',
  );
  // Preserve all enabled providers, including those awaiting a catalog refresh.
  // The vision-only chooser still lists only models matching its capability filter.
  const availableProviders = $derived(
    isPublicPreview || modelSel.visionOnly
      ? []
      : wsStore.providers.filter((p) => p.enabled).map((p) => p.name),
  );
  let unoFreeOnly = $state(false);
  function catalogFree(model: ModelPickerOption): boolean {
    if (model.isGeneric === true) return false;
    // Honor the provider's explicit free-tier suffix unless its price fields
    // contradict it. An unpriced generic/untagged model is never inferred free.
    if ((model.costPerMInputTokens ?? 0) > 0 || (model.costPerMOutputTokens ?? 0) > 0) return false;
    return model.model.endsWith(':free') ||
      (model.costPerMInputTokens === 0 && model.costPerMOutputTokens === 0);
  }
  const unoHasFree = $derived(options.some((model) =>
    model.provider === 'unorouter' && catalogFree(model)));
  const visibleOptions = $derived(
    unoFreeOnly
      ? options.filter((model) => model.provider !== 'unorouter' || catalogFree(model))
      : options,
  );

  // The refresh endpoint uses the provider's active catalog account. Never change
  // the global account or accidentally refresh another account's catalog merely
  // because this chat has a different pinned account.
  function canRefresh(provider: string): boolean {
    const status = providersStore.getProviderStatus(provider);
    const pinned = selectedAccounts[provider];
    return !!status?.enabled && (!pinned || pinned === status.activeAccountId);
  }

  function refreshProvider(provider: string) {
    if (canRefresh(provider) && !providersStore.refreshingProviders[provider]) {
      void providersStore.refreshProvider(provider);
    }
  }
</script>

<!-- Model selector -->
<div class="relative model-picker" data-testid="composer-model-control">
  <button
    type="button"
    class="model-picker-trigger flex min-h-9 items-center gap-2 rounded-lg px-3 text-sm font-medium transition-colors hover:brightness-110"
    aria-expanded={modelSel.pickerOpen}
    aria-label={modelTooltip}
    title={modelTooltip}
    style="background: var(--color-surface-2); color: {selectedModel
      ? 'var(--color-text-primary)'
      : 'var(--color-text-muted)'}; border: 1px solid var(--color-border);"
    onclick={() => {
      if (modelSel.pickerOpen) {
        modelSel.pickerOpen = false;
      } else {
        modelSel.openPicker();
      }
    }}
  >
    {#if selectedModel}
      <ProviderIcon provider={currentProvider} size={16} class="shrink-0" />
    {/if}
    <!-- Rank 9 hides the whole name and its chevron; rank 8 only caps the
         name's width first. The outer span is what rank 9 hides, so the
         inner truncation never has to undo a hide. -->
    <span class="composer-model-name" data-collapse-rank={isPublicPreview ? undefined : 9}>
      <span
        class="composer-control-label composer-model-label"
        data-collapse-rank="8"
        data-collapse-mode="truncate">{selectedModelShortLabel}</span
      >
    </span>
    <ChevronDown size={14} class="text-text-muted" data-collapse-rank="9" />
  </button>

  {#if modelSel.pickerOpen}
    <div
      class="absolute bottom-full left-0 mb-2 w-80 overflow-hidden rounded-xl border shadow-2xl z-50"
      style="background: var(--color-surface-2); border-color: var(--color-border);"
    >
      <ModelPickerMenu
        options={visibleOptions}
        {availableProviders}
        selectedValue={selectedModel}
        onSelect={(value) => void modelSel.select(value)}
        onExpandProvider={(provider) => {
          if (!isPublicPreview && canRefresh(provider)) providersStore.inspectModelCatalog(provider);
        }}
        {providerLabel}
        initialExpandedProvider={modelSel.expandedProvider}
        {catalogSize}
        searchLabel="Search quick models"
        reorderable
      >
        {#snippet header()}
          {#if modelSel.visionOnly}
            <div
              class="border-b border-[var(--color-border)] bg-[var(--color-accent)]/8 px-3 py-2 text-xs text-[var(--color-text-secondary)]"
            >
              Showing models with verified image input
            </div>
          {/if}
        {/snippet}
        {#snippet empty()}
          <div
            class="px-4 py-4 text-xs leading-relaxed"
            style="color: var(--color-text-muted);"
          >
            <div class="font-semibold mb-1" style="color: var(--color-text-secondary);">
              No models available
            </div>
            <div class="mb-3">
              Check your provider accounts and enabled models in Settings.
            </div>
            {#if onOpenSettings}
              <button
                type="button"
                class="text-[var(--color-accent)] hover:underline"
                onclick={() => {
                  modelSel.pickerOpen = false;
                  onOpenSettings();
                }}
              >
                Open Settings →
              </button>
            {/if}
          </div>
        {/snippet}
        {#snippet noMatch(query)}
          {#if modelSel.visionOnly && !query.trim()}
            No enabled models report verified image input.
          {:else}
            No models match “{query}”.
          {/if}
        {/snippet}
        {#snippet groupDetail(provider)}
          {@const providerInfo = wsStore.providers.find((entry) => entry.name === provider)}
          {#if providerInfo?.offlineReason}
            <div
              class="mx-3 mb-1.5 ml-10 rounded-md border border-[var(--color-warning)]/30 bg-[var(--color-warning-bg)] px-2 py-1 text-[11px] leading-snug text-[var(--color-warning)]"
              data-testid="provider-offline-notice"
            >
              <span class="font-medium">Offline:</span>
              {providerInfo.offlineReason} Showing cached models.
            </div>
          {/if}
        {/snippet}
        {#snippet groupExpandedHeader(provider)}
          {@const providerInfo = wsStore.providers.find((entry) => entry.name === provider)}
          {#if providerInfo && !isPublicPreview}
            {#if !modelSel.visionOnly}
              <div
                class="flex flex-wrap items-center gap-2 pb-2 pl-10 pr-3"
                data-testid={'provider-controls-' + provider}
              >
                <button
                  type="button"
                  class="flex items-center gap-1 rounded-md border border-[var(--color-border)] px-2 py-1 text-[11px] text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-3)] disabled:opacity-50"
                  aria-label={'Refresh ' + providerLabel(provider) + ' models'}
                  aria-busy={providersStore.refreshingProviders[provider] === true}
                  disabled={!canRefresh(provider) || providersStore.refreshingProviders[provider] === true}
                  title={canRefresh(provider) ? 'Refresh this provider catalog' : 'Refresh is available for the active provider account; this chat keeps its own account'}
                  onclick={() => refreshProvider(provider)}
                  onmousedown={(e) => e.stopPropagation()}
                  ontouchstart={(e) => e.stopPropagation()}
                >
                  <RefreshCw size={12} class={providersStore.refreshingProviders[provider] === true ? 'animate-spin' : ''} />
                  <span>Refresh</span>
                </button>
                {#if !canRefresh(provider)}
                  <span class="basis-full text-[10px] text-[var(--color-text-muted)]">Refresh uses the active provider account; your chat account stays unchanged.</span>
                {/if}
                {#if provider === 'unorouter' && (unoHasFree || unoFreeOnly)}
                  <label
                    class="flex items-center gap-1 text-[11px] text-[var(--color-text-secondary)]"
                    title="Catalog models marked :free or reporting zero input and output price; actual pricing may differ."
                  >
                    <input
                      type="checkbox"
                      bind:checked={unoFreeOnly}
                      onmousedown={(e) => e.stopPropagation()}
                      ontouchstart={(e) => e.stopPropagation()}
                    />
                    Free tier only
                  </label>
                {/if}
              </div>
            {/if}
            {@render accountPicker(providerInfo)}
          {/if}
        {/snippet}
        {#snippet rowDetail(model)}
          {#if model.fusion}
            <span
              class="block truncate text-[11px] font-normal"
              style="color: var(--color-text-muted);"
            >
              Two models: lead + sidekick{#if fusion.selection}
                {' '}· {model.fusion.leads.find((l) => l.id === fusion.selection?.lead)
                  ?.name ?? fusion.selection.lead} + {model.fusion.sidekicks.find(
                  (sk) => sk.id === fusion.selection?.sidekick,
                )?.name ?? fusion.selection.sidekick}{/if}
            </span>
          {/if}
        {/snippet}
        {#snippet rowTrailing(model)}
          {#if model.provider === 'freebuff'}
            {@const providerRate = freebuff.formatProviderRate(
              freebuff.providerRateForSelection(model.value, model.freebuckCost),
            )}
            {#if providerRate !== undefined}
              <span
                class="shrink-0 text-right text-[11px] font-medium text-[var(--color-accent)]"
                title="Provider-reported model rate"
              >
                {providerRate}
              </span>
            {/if}
          {/if}
        {/snippet}
      </ModelPickerMenu>
    </div>
  {/if}
</div>

{#snippet accountPicker(providerInfo: ProviderInfo)}
  {@const provider = providerInfo.name}
  {@const accounts = providerInfo.accounts ?? []}
  {@const activeId = selectedAccounts[provider] ?? providerInfo.activeAccountId}
  {#if accounts.length > 0}
    <div
      class="pl-10 pr-3 pb-2 pt-0.5"
      data-testid={`provider-account-picker-${provider}`}
    >
      <div
        class="flex flex-wrap items-center gap-1"
        role="radiogroup"
        aria-label={`${providerLabel(provider)} account`}
      >
        {#each accounts as account (provider + ":" + account.id)}
          {@const isSelected = account.id === activeId}
          <button
            type="button"
            role="radio"
            onmousedown={(e) => e.stopPropagation()}
            ontouchstart={(e) => e.stopPropagation()}
            aria-checked={isSelected}
            disabled={activatingAccounts.has(provider)}
            class="max-w-full truncate rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors {isSelected
              ? 'border-[var(--color-accent)] bg-[var(--color-accent)]/12 text-[var(--color-accent)]'
              : 'border-[var(--color-border)] bg-[var(--color-surface-1)] text-[var(--color-text-secondary)] hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text-primary)]'}"
            title={account.launchCommand
              ? `${account.label} (${account.launchCommand})`
              : account.label}
            onclick={(e) => {
              e.stopPropagation();
              onSelectAccount?.(provider, account.id);
            }}
          >
            {account.label}{account.health === 'expired' ? ' · Expired' : ''}
          </button>
        {/each}
      </div>
    </div>
  {/if}
{/snippet}

<style>
  .composer-model-name {
    display: inline-flex;
    min-width: 0;
  }

  .composer-model-label {
    max-width: 16rem;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  @container composer (max-width: 760px) {
    .model-picker-trigger {
      gap: 0.375rem;
      padding-inline: 0.5rem;
      font-size: 0.75rem;
    }
  }
</style>
