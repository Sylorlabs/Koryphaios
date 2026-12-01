<script lang="ts">
  // The reasoning-effort control: trigger chip with the brain glyph plus the
  // options dropdown. `open` is bindable because the composer's global Escape
  // handler gates stop() on the menu being closed; outside-click dismissal is
  // handled here like the attach and more-actions menus.
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import type { ReasoningConfig } from '@koryphaios/shared';
  import BrainIcon from '$lib/components/icons/BrainIcon.svelte';

  let {
    open = $bindable(false),
    config,
    level,
    isValid,
    label,
    modelDisplayName,
    onSelect,
  }: {
    open?: boolean;
    config: ReasoningConfig;
    level: string;
    isValid: boolean;
    label: (value: string) => string;
    modelDisplayName: string;
    onSelect: (value: string) => void;
  } = $props();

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
      <div class="py-1">
        {#each config.options as opt}
          <button
            type="button"
            class="w-full text-left px-4 py-3 transition-all hover:bg-[var(--color-surface-3)] group"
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
              {#if level === opt.value}
                <div
                  class="w-1.5 h-1.5 rounded-full bg-[var(--color-accent)] shadow-[0_0_8px_var(--color-accent)]"
                ></div>
              {/if}
            </div>
            <div class="text-xs leading-relaxed" style="color: var(--color-text-muted);">
              {opt.description}
            </div>
          </button>
        {/each}
      </div>
    </div>
  {/if}
</div>

<style>
  @container composer (max-width: 760px) {
    .reasoning-picker-trigger {
      gap: 0.375rem;
      padding-inline: 0.5rem;
      font-size: 0.75rem;
    }
  }
</style>
