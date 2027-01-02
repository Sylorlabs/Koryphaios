<script lang="ts">
  // The reasoning-effort control: trigger chip with the brain glyph plus the
  // options dropdown. `open` is bindable because the composer's global Escape
  // handler gates stop() on the menu being closed; outside-click dismissal is
  // handled here like the attach and more-actions menus.
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import GripVertical from 'lucide-svelte/icons/grip-vertical';
  import type { ReasoningConfig } from '@koryphaios/shared';
  import { flip } from 'svelte/animate';
  import { dragHandle, dragHandleZone, TRIGGERS, type DndEvent } from 'svelte-dnd-action';
  import BrainIcon from '$lib/components/icons/BrainIcon.svelte';
  import { applyOptionOrder, mergeOptionOrder } from '$lib/utils/option-order';
  import { isPreviewPreferenceMode, previewPreferenceStorage } from '$lib/utils/preview-preference-storage';
  import { onDestroy } from 'svelte';

  type OrderItem = ReasoningConfig['options'][number] & { id: string };
  const ORDER_STORAGE_KEY = 'koryphaios-composer-reasoning-order-v1';

  let {
    open = $bindable(false),
    config,
    level,
    isValid,
    label,
    modelDisplayName,
    sampleOrderScope,
    onSelect,
  }: {
    open?: boolean;
    config: ReasoningConfig;
    level: string;
    isValid: boolean;
    label: (value: string) => string;
    modelDisplayName: string;
    sampleOrderScope?: string;
    onSelect: (value: string) => void;
  } = $props();

  let destroyed = false;
  onDestroy(() => { destroyed = true; });
  const orderKey = () => isPreviewPreferenceMode() ? ORDER_STORAGE_KEY + ':' + (sampleOrderScope ?? 'sample') : ORDER_STORAGE_KEY;

  function loadOrder(): string[] {
    try {
      const saved: unknown = JSON.parse(previewPreferenceStorage()?.getItem(orderKey()) ?? 'null');
      return Array.isArray(saved) ? saved.filter((key): key is string => typeof key === 'string') : [];
    } catch {
      return [];
    }
  }

  let savedOrder = $state(loadOrder());
  let preview = $state<{ catalog: string; items: OrderItem[] } | null>(null);
  const catalogOptions = $derived(new Map(config.options.map((opt) => [opt.value, opt])));
  const catalogKeys = $derived([...catalogOptions.keys()]);
  const catalog = $derived(JSON.stringify(catalogKeys));
  const options = $derived.by(() => {
    if (preview?.catalog === catalog) return preview.items;
    return applyOptionOrder(catalogKeys, savedOrder).flatMap((id) => {
      const opt = catalogOptions.get(id);
      return opt ? [{ ...opt, id }] : [];
    });
  });

  $effect(() => {
    if (!open || preview?.catalog !== catalog) preview = null;
  });

  function previewOrder(event: CustomEvent<DndEvent<OrderItem>>) {
    if (destroyed) return;
    preview = event.detail.info.trigger === TRIGGERS.DRAG_STOPPED
      ? null
      : { catalog, items: event.detail.items };
  }

  function saveOrder(event: CustomEvent<DndEvent<OrderItem>>) {
    if (destroyed) return;
    preview = null;
    const visibleOrder = event.detail.items.map((item) => item.id);
    if (
      new Set(visibleOrder).size !== catalogKeys.length ||
      visibleOrder.some((id) => !catalogOptions.has(id))
    ) return;
    savedOrder = mergeOptionOrder(savedOrder, visibleOrder);
    try {
      previewPreferenceStorage()?.setItem(orderKey(), JSON.stringify(savedOrder));
    } catch {
      // Keep the current order when device storage is unavailable.
    }
  }

  function handleClickOutside(e: MouseEvent) {
    if (!(e.target as HTMLElement).closest('.reasoning-picker')) open = false;
  }
</script>

<svelte:window onclick={handleClickOutside} />

<!-- Reasoning toggle - shows/hides based on provider+model -->
<div class="relative reasoning-picker" data-testid="composer-reasoning-control">
  <button
    type="button"
    class="reasoning-picker-trigger flex min-h-9 items-center gap-2 rounded-lg px-3 text-sm font-medium transition-colors hover:brightness-110"
    aria-expanded={open}
    aria-label={isValid
      ? `Reasoning: ${label(level)}`
      : 'Choose reasoning effort for this model'}
    style="background: var(--color-surface-2); color: {isValid
      ? 'var(--color-text-primary)'
      : 'var(--color-text-muted)'}; border: 1px solid var(--color-border);"
    onclick={() => (open = !open)}
    title={isValid ? `Reasoning: ${label(level)}` : 'Choose reasoning effort for this model'}
  >
    <BrainIcon reasoningLevel={isValid ? level : ''} size={20} class="text-[var(--color-accent)]" />
    <span class="composer-control-label" data-collapse-rank="7"
      >{isValid ? label(level) : 'Choose reasoning'}</span
    >
    <ChevronDown size={14} class="text-text-muted" data-collapse-rank="7" />
  </button>

  {#if open}
    <div
      class="absolute bottom-full left-0 mb-2 w-72 rounded-xl border shadow-2xl z-50 overflow-hidden backdrop-blur-md"
      style="background: var(--color-surface-2); border-color: var(--color-border);"
    >
      <div
        class="px-4 py-2.5 text-xs font-medium"
        style="color: var(--color-text-secondary); border-bottom: 1px solid var(--color-border);"
      >
        {`${modelDisplayName} · ${isValid ? label(level) : 'Choose reasoning'}`}
      </div>
      <div
        class="py-1"
        role="list"
        aria-label="Reasoning options"
        use:dragHandleZone={{
          items: options,
          type: 'composer-reasoning-order',
          flipDurationMs: 150,
          dropFromOthersDisabled: true,
          dropTargetStyle: { outline: 'none' },
        }}
        onconsider={previewOrder}
        onfinalize={saveOrder}
      >
        {#each options as opt (opt.id)}
          <div
            role="listitem"
            aria-label={opt.label}
            class="reasoning-option flex items-stretch hover:bg-[var(--color-surface-3)]"
            animate:flip={{ duration: 150 }}
          >
            <button
              type="button"
              class="min-w-0 flex-1 text-left px-4 py-3"
              onclick={() => {
                open = false;
                onSelect(opt.value);
              }}
            >
              <div class="flex items-center justify-between mb-0.5">
                <span
                  class="text-sm font-semibold {level === opt.value
                    ? 'text-[var(--color-accent)]'
                    : 'text-[var(--color-text-primary)]'}"
                >
                  {opt.label}
                </span>
              </div>
              <div class="text-xs leading-relaxed" style="color: var(--color-text-muted);">
                {opt.description}
              </div>
            </button>
            {#if catalogKeys.length > 1}
              <div
                use:dragHandle
                role="button"
                tabindex="0"
                class="reasoning-drag-handle flex w-9 shrink-0 items-center justify-center text-text-muted"
                aria-label={`Reorder ${opt.label}`}
                title={`Drag to reorder ${opt.label}`}
              >
                <GripVertical size={15} />
              </div>
            {/if}
          </div>
        {/each}
      </div>
    </div>
  {/if}
</div>

<style>
  .reasoning-drag-handle:hover,
  .reasoning-drag-handle:focus-visible {
    color: var(--color-text-primary);
  }

  @container composer (max-width: 760px) {
    .reasoning-picker-trigger {
      gap: 0.375rem;
      padding-inline: 0.5rem;
      font-size: 0.75rem;
    }
  }
</style>
