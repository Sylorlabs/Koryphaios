<script lang="ts">
  /**
   * The model picker's search box and provider-grouped model list. The
   * composer's model button and the fallback-chain editor both render this, so
   * picking a model looks and behaves the same everywhere. The caller owns the
   * surrounding popover and decides what a pick does.
   */
  import type { Snippet } from 'svelte';
  import Search from 'lucide-svelte/icons/search';
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import ChevronRight from 'lucide-svelte/icons/chevron-right';
  import Check from 'lucide-svelte/icons/check';
  import ProviderIcon from '$lib/components/icons/ProviderIcon.svelte';
  import {
    filterModelPickerOptions,
    groupModelPickerOptions,
    providerDisplayLabel,
    type ModelPickerOption,
  } from '$lib/utils/model-picker-options';
  import { modelPriceLabel } from '$lib/utils/model-price';

  interface Props {
    options: ModelPickerOption[];
    selectedValue?: string;
    onSelect: (value: string) => void;
    providerLabel?: (provider: string) => string;
    /** Provider expanded when the menu opens (usually the selected model's). */
    initialExpandedProvider?: string;
    /** Size of the whole catalog; 0 shows `empty`. Defaults to `options.length`. */
    catalogSize?: number;
    searchLabel?: string;
    searchPlaceholder?: string;
    autofocus?: boolean;
    listClass?: string;
    header?: Snippet;
    empty?: Snippet;
    noMatch?: Snippet<[string]>;
    /** Rendered under a provider's header row, expanded or not (e.g. an account balance). */
    groupDetail?: Snippet<[string]>;
    /** Rendered inside an expanded provider group just above its models (e.g. multi-account picker). */
    groupExpandedHeader?: Snippet<[string]>;
    rowDetail?: Snippet<[ModelPickerOption]>;
    rowTrailing?: Snippet<[ModelPickerOption]>;
    /** Show the catalog price per 1M tokens, or "price unknown". Freebuff
     *  (account-rate) and fusion rows are left to the caller. */
    showPrices?: boolean;
  }

  let {
    options,
    selectedValue = '',
    onSelect,
    providerLabel = providerDisplayLabel,
    initialExpandedProvider,
    catalogSize,
    searchLabel = 'Search models',
    searchPlaceholder = 'Search models…',
    autofocus = false,
    listClass = 'max-h-72',
    header,
    empty,
    noMatch,
    groupDetail,
    groupExpandedHeader,
    rowDetail,
    rowTrailing,
    showPrices = true,
  }: Props = $props();

  let query = $state('');
  let searchEl = $state<HTMLInputElement>();
  const searching = $derived(query.trim().length > 0);
  const filtered = $derived(filterModelPickerOptions(options, query, providerLabel));
  const groups = $derived(groupModelPickerOptions(filtered, providerLabel));

  function initialExpanded(): Set<string> {
    if (initialExpandedProvider) return new Set([initialExpandedProvider]);
    const providers = new Set(options.map((option) => option.provider));
    return providers.size === 1 ? providers : new Set();
  }
  // Seeded once when the menu opens; the user's toggles own it afterwards.
  let expanded = $state<Set<string>>(initialExpanded());

  function toggle(provider: string) {
    if (searching) return;
    const next = new Set(expanded);
    if (next.has(provider)) next.delete(provider);
    else next.add(provider);
    expanded = next;
  }

  $effect(() => {
    if (autofocus) searchEl?.focus();
  });
</script>

{#if header}{@render header()}{/if}
<div class="relative border-b p-2.5" style="border-color: var(--color-border);">
  <Search
    class="pointer-events-none absolute left-5 top-1/2 -translate-y-1/2"
    size={15}
    style="color: var(--color-text-muted);"
  />
  <input
    bind:this={searchEl}
    type="search"
    bind:value={query}
    aria-label={searchLabel}
    placeholder={searchPlaceholder}
    class="w-full rounded-lg border bg-[var(--color-surface-1)] py-2 pr-3 text-sm text-[var(--color-text-primary)] outline-none placeholder:text-[var(--color-text-muted)] focus:border-[var(--color-accent)]"
    style="border-color: var(--color-border); padding-left: 2.25rem;"
  />
</div>
<div class="{listClass} overflow-y-auto" data-testid="model-picker-list">
  {#if (catalogSize ?? options.length) === 0}
    {#if empty}
      {@render empty()}
    {:else}
      <div class="px-4 py-5 text-center text-xs" style="color: var(--color-text-muted);">
        No provider connected.
      </div>
    {/if}
  {:else if filtered.length === 0}
    <div class="px-4 py-5 text-center text-xs" style="color: var(--color-text-muted);">
      {#if noMatch}
        {@render noMatch(query)}
      {:else}
        No models match “{query}”.
      {/if}
    </div>
  {:else}
    <div class="py-1">
      {#each groups as group (group.provider)}
        <div>
          <button
            type="button"
            class="w-full flex items-center justify-between gap-2 px-3 py-2.5 text-left transition-colors hover:bg-[var(--color-surface-3)] {selectedValue.startsWith(
              `${group.provider}:`,
            )
              ? 'bg-[var(--color-surface-3)]/50'
              : ''}"
            style="color: var(--color-text-primary);"
            onclick={() => toggle(group.provider)}
            aria-expanded={searching || expanded.has(group.provider)}
          >
            <div class="flex min-w-0 flex-1 items-center gap-2">
              <ProviderIcon provider={group.provider} size={16} class="shrink-0" />
              <span class="min-w-0 truncate text-sm font-medium">{group.label}</span>
              <span class="text-xs text-[var(--color-text-muted)]">({group.models.length})</span>
            </div>
            <div class="ml-auto flex shrink-0 items-center gap-1.5">
              <span
                class="flex h-5 w-5 shrink-0 items-center justify-center text-[var(--color-text-muted)]"
              >
                {#if searching || expanded.has(group.provider)}
                  <ChevronDown size={14} />
                {:else}
                  <ChevronRight size={14} />
                {/if}
              </span>
            </div>
          </button>
          {#if groupDetail}{@render groupDetail(group.provider)}{/if}
          {#if searching || expanded.has(group.provider)}
            {#if groupExpandedHeader}{@render groupExpandedHeader(group.provider)}{/if}
            <div class="pb-1">
              {#each group.models as model (model.value)}
                <button
                  type="button"
                  class="w-full text-left pl-10 pr-3 py-2 text-sm leading-tight transition-colors hover:bg-[var(--color-surface-3)] flex items-center gap-2 {selectedValue ===
                  model.value
                    ? 'text-[var(--color-accent)]'
                    : ''}"
                  style="color: {selectedValue === model.value
                    ? 'var(--color-accent)'
                    : 'var(--color-text-secondary)'};"
                  data-model-value={model.value}
                  onclick={() => onSelect(model.value)}
                >
                  <span class="min-w-0 flex-1 truncate">
                    {model.name}
                    {#if rowDetail}{@render rowDetail(model)}{/if}
                  </span>
                  {#if rowTrailing}{@render rowTrailing(model)}{/if}
                  {#if showPrices && model.provider !== 'freebuff' && !model.fusion}
                    {@const price = modelPriceLabel(model)}
                    <span
                      class="shrink-0 text-right text-[11px] {price.known
                        ? 'text-[var(--color-text-secondary)]'
                        : 'italic text-[var(--color-text-muted)]'}"
                      title={price.title}
                      data-testid="model-picker-price"
                    >
                      {price.label}
                    </span>
                  {/if}
                  {#if selectedValue === model.value}
                    <Check size={14} class="shrink-0" />
                  {/if}
                </button>
              {/each}
            </div>
          {/if}
        </div>
      {/each}
    </div>
  {/if}
</div>
