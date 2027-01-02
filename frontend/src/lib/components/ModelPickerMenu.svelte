<script lang="ts">
  /**
   * The model picker's search box and provider-grouped model list. The
   * composer's model button and the fallback-chain editor both render this, so
   * picking a model looks and behaves the same everywhere. The composer also
   * opts into a personal order. The caller owns the surrounding popover.
   */
  import { untrack, type Snippet } from 'svelte';
  import { flip } from 'svelte/animate';
  import { dndzone, SOURCES, type DndEvent } from 'svelte-dnd-action';
  import Search from 'lucide-svelte/icons/search';
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import ChevronRight from 'lucide-svelte/icons/chevron-right';
  import Check from 'lucide-svelte/icons/check';
  import ProviderIcon from '$lib/components/icons/ProviderIcon.svelte';
  import {
    filterModelPickerOptions,
    groupModelPickerOptions,
    providerDisplayLabel,
    type ModelPickerGroup,
    type ModelPickerOption,
  } from '$lib/utils/model-picker-options';
  import { modelPriceLabel } from '$lib/utils/model-price';
  import { applyOptionOrder, mergeOptionOrder } from '$lib/utils/option-order';
  import { previewPreferenceStorage } from '$lib/utils/preview-preference-storage';

  const ORDER_STORAGE_KEY = 'koryphaios-composer-model-order';
  const FLIP_MS = 140;

  interface PickerOrder {
    providers: string[];
    models: Record<string, string[]>;
  }

  type SortableModel = ModelPickerOption & { id: string; isDndShadowItem?: boolean };
  type SortableGroup = Omit<ModelPickerGroup, 'models'> & {
    id: string;
    isDndShadowItem?: boolean;
    models: SortableModel[];
  };

  function isStringList(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((item) => typeof item === 'string');
  }

  function loadOrder(): PickerOrder {
    try {
      const saved = JSON.parse(previewPreferenceStorage()?.getItem(ORDER_STORAGE_KEY) ?? 'null') as
        | Partial<PickerOrder>
        | null;
      if (saved) {
        return {
          providers: isStringList(saved.providers) ? saved.providers : [],
          models: Object.fromEntries(
            Object.entries(saved.models ?? {}).filter(([, models]) => isStringList(models)),
          ),
        };
      }
    } catch {
      // The picker still works with its catalog order when storage is unavailable.
    }
    return { providers: [], models: {} };
  }

  function ordered<T extends { id: string }>(items: T[], preferred: readonly string[]): T[] {
    if (preferred.length === 0) return items;
    const byId = new Map(items.map((item) => [item.id, item]));
    return applyOptionOrder([...byId.keys()], preferred).map((id) => byId.get(id)!);
  }

  interface Props {
    options: ModelPickerOption[];
    /** Enabled providers retained even when their model catalog is empty. */
    availableProviders?: string[];
    selectedValue?: string;
    onSelect: (value: string) => void;
    onExpandProvider?: (provider: string) => void;
    providerLabel?: (provider: string) => string;
    /** Provider expanded when the menu opens (usually the selected model's). */
    initialExpandedProvider?: string;
    /** Size of the whole catalog; 0 shows `empty`. Defaults to `options.length`. */
    catalogSize?: number;
    searchLabel?: string;
    searchPlaceholder?: string;
    autofocus?: boolean;
    /** Enable the composer’s saved provider and model order. */
    reorderable?: boolean;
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
    availableProviders = [],
    selectedValue = '',
    onSelect,
    onExpandProvider,
    providerLabel = providerDisplayLabel,
    initialExpandedProvider,
    catalogSize,
    searchLabel = 'Search models',
    searchPlaceholder = 'Search models…',
    autofocus = false,
    reorderable = false,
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
  const zoneId = $props.id();
  const providerZone = `${zoneId}-providers`;
  let order = $state<PickerOrder>(
    untrack(() => reorderable ? loadOrder() : { providers: [], models: {} }),
  );
  let groupPreview = $state.raw<SortableGroup[] | undefined>(undefined);
  let modelPreview = $state.raw<{ provider: string; items: SortableModel[] } | undefined>(undefined);
  const searching = $derived(query.trim().length > 0);
  const filtered = $derived(filterModelPickerOptions(options, query, providerLabel));
  const providerGroups = $derived.by((): SortableGroup[] => {
    const groups = groupModelPickerOptions(filtered, providerLabel).map((group) => {
      const models = group.models.map((model) => ({ ...model, id: model.value }));
      return {
        ...group,
        id: group.provider,
        models: reorderable ? ordered(models, savedModelOrder(group.provider)) : models,
      };
    });
    const needle = query.trim().toLowerCase();
    for (const provider of availableProviders) {
      if (
        !groups.some((group) => group.provider === provider) &&
        (!searching || (providerLabel(provider) + ' ' + provider).toLowerCase().includes(needle))
      ) {
        groups.push({ provider, label: providerLabel(provider), models: [], id: provider });
      }
    }
    // Catalog refresh must not move an empty row merely because it gained models.
    const catalogOrder = availableProviders.length ? ordered(groups, availableProviders) : groups;
    return reorderable ? ordered(catalogOrder, order.providers) : catalogOrder;
  });
  const groups = $derived(reorderable && groupPreview ? groupPreview : providerGroups);

  function savedModelOrder(provider: string): string[] {
    return Object.hasOwn(order.models, provider) ? order.models[provider] : [];
  }

  function storeOrder() {
    try {
      previewPreferenceStorage()?.setItem(ORDER_STORAGE_KEY, JSON.stringify(order));
    } catch {
      // Keep the in-memory order usable when storage is unavailable.
    }
  }

  function mergeVisibleOrder(saved: string[], available: string[], reordered: string[]): string[] {
    // Keep the catalog positions of rows hidden by search and the saved
    // positions of rows missing from the current catalog.
    const fullOrder = mergeOptionOrder(saved, applyOptionOrder(available, saved));
    return mergeOptionOrder(fullOrder, reordered);
  }

  function saveProviderOrder(event: CustomEvent<DndEvent<SortableGroup>>) {
    groupPreview = undefined;
    if (!reorderable) return;
    order.providers = mergeVisibleOrder(
      order.providers,
      [...availableProviders, ...options.map((model) => model.provider)],
      event.detail.items.map((group) => group.provider),
    );
    storeOrder();
  }

  function saveModelOrder(provider: string, event: CustomEvent<DndEvent<SortableModel>>) {
    modelPreview = undefined;
    if (!reorderable) return;
    order.models = {
      ...order.models,
      [provider]: mergeVisibleOrder(
        savedModelOrder(provider),
        options.filter((model) => model.provider === provider).map((model) => model.value),
        event.detail.items.map((model) => model.value),
      ),
    };
    storeOrder();
  }

  function changeSearch() {
    groupPreview = undefined;
    modelPreview = undefined;
  }

  function initialExpanded(): Set<string> {
    if (initialExpandedProvider) return new Set([initialExpandedProvider]);
    const providers = new Set([...availableProviders, ...options.map((option) => option.provider)]);
    return providers.size === 1 ? providers : new Set();
  }
  // Seeded once when the menu opens; the user's toggles own it afterwards.
  let expanded = $state<Set<string>>(initialExpanded());

  function toggle(provider: string) {
    if (searching) return;
    const next = new Set(expanded);
    if (next.has(provider)) next.delete(provider);
    else {
      next.add(provider);
      onExpandProvider?.(provider);
    }
    expanded = next;
  }

  $effect(() => {
    if (autofocus) searchEl?.focus();
  });
</script>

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
    oninput={changeSearch}
    aria-label={searchLabel}
    placeholder={searchPlaceholder}
    class="w-full rounded-lg border bg-[var(--color-surface-1)] py-2 pr-3 text-sm text-[var(--color-text-primary)] outline-none placeholder:text-[var(--color-text-muted)] focus:border-[var(--color-accent)]"
    style="border-color: var(--color-border); padding-left: 2.25rem;"
  />
</div>
{#if header}{@render header()}{/if}
<div class="{listClass} overflow-y-auto" data-testid="model-picker-list">
  {#if (catalogSize ?? options.length) === 0 && !availableProviders.length}
    {#if empty}
      {@render empty()}
    {:else}
      <div class="px-4 py-5 text-center text-xs" style="color: var(--color-text-muted);">
        No provider connected.
      </div>
    {/if}
  {:else if groups.length === 0}
    <div class="px-4 py-5 text-center text-xs" style="color: var(--color-text-muted);">
      {#if noMatch}
        {@render noMatch(query)}
      {:else}
        No models match “{query}”.
      {/if}
    </div>
  {:else if reorderable && groups.length > 1}
    <div
      class="py-1"
      role="list"
      aria-label="Providers"
      use:dndzone={{
        items: groups,
        type: providerZone,
        flipDurationMs: FLIP_MS,
        zoneTabIndex: -1,
        dropTargetStyle: {},
        useCursorForDetection: true,
      }}
      onconsider={(e) => {
        if (e.detail.info.source === SOURCES.POINTER) groupPreview = e.detail.items;
      }}
      onfinalize={saveProviderOrder}
    >
      {@render providerRows()}
    </div>
  {:else}
    <div class="py-1" role="list" aria-label="Providers">
      {@render providerRows()}
    </div>
  {/if}
</div>

{#snippet providerRows()}
  {#each groups as group (`${group.id}:${!!group.isDndShadowItem}`)}
    <div
      role="listitem"
      aria-label={group.label}
      data-is-dnd-shadow-item-hint={group.isDndShadowItem}
      data-provider-group={group.provider}
      animate:flip={{ duration: reorderable ? FLIP_MS : 0 }}
    >
      <div class="flex items-center">
        <button
          type="button"
          class="flex min-w-0 flex-1 items-center justify-between gap-2 px-3 py-2.5 text-left transition-colors hover:bg-[var(--color-surface-3)] {selectedValue.startsWith(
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
      </div>
      {#if groupDetail}{@render groupDetail(group.provider)}{/if}
      {#if searching || expanded.has(group.provider)}
        {@const models = reorderable && modelPreview?.provider === group.provider ? modelPreview.items : group.models}
        {@const label = `${group.label} models`}
        {#if groupExpandedHeader}{@render groupExpandedHeader(group.provider)}{/if}
        {#if reorderable && models.length > 1 && !group.isDndShadowItem}
          <div
            class="pb-1"
            role="list"
            aria-label={label}
            use:dndzone={{
              items: models,
              type: `${zoneId}-models-${group.provider}`,
              flipDurationMs: FLIP_MS,
              zoneTabIndex: -1,
              dropTargetStyle: {},
              useCursorForDetection: true,
            }}
            onconsider={(e) => {
              if (e.detail.info.source === SOURCES.POINTER) {
                modelPreview = { provider: group.provider, items: e.detail.items };
              }
            }}
            onfinalize={(e) => saveModelOrder(group.provider, e)}
          >
            {@render modelRows(models, true)}
          </div>
        {:else}
          <div class="pb-1" role="list" aria-label={label}>
            {@render modelRows(models, false)}
          </div>
        {/if}
      {/if}
    </div>
  {/each}
{/snippet}

{#snippet modelRows(models: SortableModel[], showGrips: boolean)}
  {#each models as model (`${model.id}:${!!model.isDndShadowItem}`)}
    <div
      class="flex items-center"
      role="listitem"
      aria-label={model.name}
      animate:flip={{ duration: showGrips ? FLIP_MS : 0 }}
    >
      <button
        type="button"
        class="min-w-0 flex-1 text-left pl-10 pr-3 py-2 text-sm leading-tight transition-colors hover:bg-[var(--color-surface-3)] flex items-center gap-2 {selectedValue ===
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
    </div>
  {/each}
{/snippet}
