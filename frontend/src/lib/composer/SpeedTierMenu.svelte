<script lang="ts">
  // The Fast/Priority split chip: click cycles tiers, the chevron opens the
  // menu. State lives in the speed-tier composable; this is the menu surface.
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import Zap from 'lucide-svelte/icons/zap';
  import Check from 'lucide-svelte/icons/check';
  import type { SpeedTier } from './speed-tier.svelte';

  interface Props {
    speed: SpeedTier;
    modelDisplayName: string;
    onInspect?: () => void;
  }

  let { speed, modelDisplayName, onInspect }: Props = $props();
  const displayedTier = $derived(
    speed.active?.label ?? (speed.showMenu ? speed.defaultLabel : speed.label),
  );
</script>

<div class="relative fast-mode-picker" data-testid="composer-fast-control">
  <div
    class="fast-mode-control flex min-h-9 items-stretch rounded-lg text-sm font-medium transition-colors hover:brightness-110"
    style="background: {speed.active
      ? 'color-mix(in srgb, var(--color-accent) 14%, var(--color-surface-3))'
      : 'var(--color-surface-3)'}; color: {speed.active
      ? 'var(--color-accent)'
      : 'var(--color-text-primary)'}; border: 1px solid {speed.active
      ? 'var(--color-accent)'
      : 'var(--color-border)'};"
  >
    <button
      type="button"
      class="flex items-center gap-2 pl-3 {speed.showMenu ? 'pr-1.5' : 'pr-3'}"
      onclick={() => {
        onInspect?.();
        speed.cycle();
      }}
      aria-label={speed.showMenu
        ? `Service mode: ${displayedTier}`
        : `${speed.label}: ${speed.active ? 'on' : 'off'}`}
      aria-pressed={speed.showMenu ? undefined : Boolean(speed.active)}
    >
      <Zap size={17} fill={speed.active ? 'currentColor' : 'none'} />
      <span class="composer-control-label max-w-36 truncate" data-collapse-rank="2"
        >{displayedTier}</span
      >
    </button>
    {#if speed.showMenu}
      <button
        type="button"
        class="flex items-center px-1.5"
        onclick={() => {
          speed.menuOpen = !speed.menuOpen;
          if (speed.menuOpen) onInspect?.();
        }}
        aria-haspopup="menu"
        aria-expanded={speed.menuOpen}
        aria-label="Service mode options"
      >
        <ChevronDown size={14} class="text-text-muted" data-collapse-rank="2" />
      </button>
    {/if}
  </div>

  {#if speed.menuOpen && speed.showMenu}
    <div
      class="absolute bottom-full left-0 mb-2 w-[min(18rem,calc(100vw-2rem))] rounded-xl border shadow-2xl z-50 overflow-hidden backdrop-blur-md"
      style="background: var(--color-surface-2); border-color: var(--color-border);"
      role="menu"
      aria-label="Service mode"
    >
      <div
        class="px-4 py-2.5 text-xs font-medium"
        style="color: var(--color-text-secondary); border-bottom: 1px solid var(--color-border);"
      >
        {`${modelDisplayName} · Service mode`}
      </div>
      <div class="max-h-[50vh] overflow-y-auto py-1">
        <button
          type="button"
          role="menuitemradio"
          aria-checked={!speed.active}
          class="w-full text-left px-4 py-2.5 transition-all hover:bg-[var(--color-surface-3)]"
          onclick={() => speed.select(null)}
        >
          <div class="flex items-center justify-between">
            <span
              class="text-sm font-semibold {!speed.active
                ? 'text-[var(--color-accent)]'
                : 'text-[var(--color-text-primary)]'}"
            >
              {speed.defaultLabel}
            </span>
            {#if !speed.active}
              <Check size={15} class="text-[var(--color-accent)]" />
            {/if}
          </div>
          {#if speed.defaultTier?.description}
            <div class="mt-0.5 text-xs leading-relaxed" style="color: var(--color-text-muted);">
              {speed.defaultTier.description}
            </div>
          {/if}
        </button>
        {#each speed.tiers as tier (tier.id)}
          <button
            type="button"
            role="menuitemradio"
            aria-checked={speed.tier === tier.id}
            class="w-full text-left px-4 py-2.5 transition-all hover:bg-[var(--color-surface-3)]"
            onclick={() => speed.select(tier.id)}
          >
            <div class="flex items-center justify-between">
              <span
                class="text-sm font-semibold {speed.tier === tier.id
                  ? 'text-[var(--color-accent)]'
                  : 'text-[var(--color-text-primary)]'}"
              >
                {tier.label}
              </span>
              {#if speed.tier === tier.id}
                <Check size={15} class="text-[var(--color-accent)]" />
              {/if}
            </div>
            <div class="mt-0.5 text-xs leading-relaxed" style="color: var(--color-text-muted);">
              {tier.description}
            </div>
          </button>
        {/each}
      </div>
    </div>
  {/if}
</div>

<style>
  /* The composer card owns the `composer` inline-size container (declared on
     .command-input); descendants inside child components answer the same
     container query. */
  @container composer (max-width: 760px) {
    .fast-mode-control {
      gap: 0.375rem;
      padding-inline: 0.5rem;
      font-size: 0.75rem;
    }
  }
</style>
