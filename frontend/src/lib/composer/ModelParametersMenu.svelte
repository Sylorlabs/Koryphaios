<script lang="ts">
  // The "Model settings" chip + dialog: provider-reported tunable parameters.
  // State lives in the model-parameters composable; this is the menu surface.
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import SlidersHorizontal from 'lucide-svelte/icons/sliders-horizontal';
  import Info from 'lucide-svelte/icons/info';
  import SettingsSwitch from '$lib/components/SettingsSwitch.svelte';
  import KorySlider from '$lib/components/KorySlider.svelte';
  import KorySelect from '$lib/components/KorySelect.svelte';
  import NumberStepper from '$lib/components/NumberStepper.svelte';
  import type { ModelParameters } from './model-parameters.svelte';

  interface Props {
    params: ModelParameters;
    modelDisplayName: string;
    onInspect?: () => void;
  }

  let { params, modelDisplayName, onInspect }: Props = $props();
</script>

<div class="relative model-params-picker" data-testid="composer-model-params-control">
  <button
    type="button"
    class="fast-mode-control flex min-h-9 items-center gap-2 rounded-lg px-3 text-sm font-medium transition-colors hover:brightness-110"
    style="background: var(--color-surface-3); color: var(--color-text-primary); border: 1px solid var(--color-border);"
    aria-haspopup="dialog"
    aria-expanded={params.menuOpen}
    aria-label="Model settings"
    onclick={() => {
      params.menuOpen = !params.menuOpen;
      if (params.menuOpen) onInspect?.();
    }}
  >
    <SlidersHorizontal
      size={17}
      color={params.overrideCount > 0 ? 'var(--color-accent)' : 'currentColor'}
    />
    <span class="composer-control-label" data-collapse-rank="4">Model settings</span>
    <ChevronDown size={14} class="text-text-muted" data-collapse-rank="4" />
  </button>

  {#if params.menuOpen}
    <div
      class="absolute bottom-full left-0 mb-2 w-[min(22rem,calc(100vw-2rem))] rounded-xl border shadow-2xl z-50 overflow-hidden backdrop-blur-md"
      style="background: var(--color-surface-2); border-color: var(--color-border);"
      role="dialog"
      aria-label="Model settings"
    >
      <div
        class="px-4 py-2.5 text-xs font-medium"
        style="color: var(--color-text-secondary); border-bottom: 1px solid var(--color-border);"
      >
        {`${modelDisplayName} · Model settings`}
      </div>
      <div class="max-h-[60vh] overflow-y-auto py-1">
        {#each params.defs as def (def.key)}
          {@const bounded = def.kind !== 'enum' && def.min !== undefined && def.max !== undefined}
          {@const overridden = params.sanitized[def.key] !== undefined}
          <div
            class="px-4 py-2"
            style="border-bottom: 1px solid color-mix(in srgb, var(--color-border) 45%, transparent);"
          >
            {#if def.key === 'max_tokens'}
              <div class="flex items-center gap-3">
                <div class="shrink-0">
                  <SettingsSwitch
                    checked={overridden}
                    label="Force max"
                    description="Force an explicit maximum output-token limit."
                    minimal
                    compact
                    quiet
                    onchange={() =>
                      overridden ? params.reset(def.key) : params.set(def.key, def.max ?? 1)}
                  />
                </div>
                <div class="flex min-w-0 flex-1 items-center gap-1.5">
                  <span
                    class="text-xs font-medium {overridden
                      ? 'text-[var(--color-accent)]'
                      : 'text-[var(--color-text-primary)]'}">{def.label}</span
                  >
                  <span
                    class="inline-flex shrink-0 cursor-help items-center text-[var(--color-text-muted)] transition-colors hover:text-[var(--color-text-primary)]"
                    role="img"
                    aria-label={params.hint(def)}
                    title={params.hint(def)}
                  >
                    <Info size={12} />
                  </span>
                  <span
                    class="font-mono text-xs tabular-nums {overridden
                      ? 'text-[var(--color-accent)]'
                      : 'text-[var(--color-text-muted)]'}"
                  >
                    {overridden ? params.formattedValue(def) : '∞'}
                  </span>
                </div>
              </div>
              <div
                class="mt-1 text-[11px] leading-snug line-clamp-2"
                style="color: var(--color-text-muted);"
              >
                {def.description}
              </div>
              {#if overridden}
                <div class="mt-2">
                  <KorySlider
                    id={`model-param-${def.key}`}
                    label="Limit"
                    description=""
                    displayValue={params.formattedValue(def)}
                    valueTone="accent"
                    value={params.number(def)}
                    min={def.min!}
                    max={def.max!}
                    step={def.step ?? 1}
                    onchange={(v) => params.set(def.key, v)}
                    compact
                  />
                </div>
              {/if}
            {:else if bounded}
              <KorySlider
                id={`model-param-${def.key}`}
                label={def.label}
                description={def.description}
                displayValue={params.formattedValue(def)}
                valueTone={overridden ? 'accent' : 'muted'}
                value={params.number(def)}
                min={def.min!}
                max={def.max!}
                step={def.step ?? 1}
                onchange={(v) => params.set(def.key, v)}
                compact
              />
            {:else if def.kind === 'enum'}
              {#if (def.options?.length ?? 0) > 4}
                <KorySelect
                  label={def.label}
                  value={String(params.sanitized[def.key] ?? '')}
                  options={[
                    { value: '', label: 'Provider default' },
                    ...(def.options ?? []).map((value) => ({ value, label: value })),
                  ]}
                  onchange={(value) => (value ? params.set(def.key, value) : params.reset(def.key))}
                  menuClass="model-params-picker"
                  compact
                />
              {:else}
                <div
                  class="flex items-center gap-1.5 text-xs font-medium {overridden
                    ? 'text-[var(--color-accent)]'
                    : 'text-[var(--color-text-primary)]'}"
                >
                  <span>{def.label}</span>
                  <span
                    class="inline-flex shrink-0 cursor-help items-center text-[var(--color-text-muted)] transition-colors hover:text-[var(--color-text-primary)]"
                    role="img"
                    aria-label={params.hint(def)}
                    title={params.hint(def)}
                  >
                    <Info size={12} />
                  </span>
                </div>
                <div
                  class="mt-1.5 flex rounded-lg p-0.5"
                  style="background: var(--color-surface-3);"
                  role="radiogroup"
                  aria-label={def.label}
                >
                  {#each def.options ?? [] as option (option)}
                    <button
                      type="button"
                      role="radio"
                      aria-checked={params.sanitized[def.key] === option}
                      class="flex-1 rounded-md px-2 py-1 text-xs font-medium transition-colors {params
                        .sanitized[def.key] === option
                        ? 'text-[var(--color-accent)]'
                        : 'text-[var(--color-text-secondary)]'}"
                      style={params.sanitized[def.key] === option
                        ? 'background: var(--color-surface-2);'
                        : ''}
                      onclick={() =>
                        params.sanitized[def.key] === option
                          ? params.reset(def.key)
                          : params.set(def.key, option)}
                    >
                      {option}
                    </button>
                  {/each}
                </div>
              {/if}
              <div
                class="mt-1 text-[11px] leading-snug line-clamp-2"
                style="color: var(--color-text-muted);"
              >
                {def.description}
              </div>
            {:else}
              <div class="flex items-center justify-between gap-3">
                <span
                  class="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-xs font-medium {overridden
                    ? 'text-[var(--color-accent)]'
                    : 'text-[var(--color-text-primary)]'}"
                >
                  <span>{def.label}</span>
                  <span
                    class="inline-flex shrink-0 cursor-help items-center text-[var(--color-text-muted)] transition-colors hover:text-[var(--color-text-primary)]"
                    role="img"
                    aria-label={params.hint(def)}
                    title={params.hint(def)}
                  >
                    <Info size={12} />
                  </span>
                </span>
                <NumberStepper
                  value={params.number(def)}
                  min={def.min ?? 0}
                  max={Number.MAX_SAFE_INTEGER}
                  step={def.step ?? 1}
                  label={def.label}
                  onchange={(v) => params.set(def.key, v)}
                  compact
                  quiet
                />
              </div>
              <div
                class="mt-1 text-[11px] leading-snug line-clamp-2"
                style="color: var(--color-text-muted);"
              >
                {def.description}
              </div>
            {/if}
          </div>
        {/each}
      </div>
      {#if params.overrideCount > 0}
        <div class="flex items-center justify-end px-4 py-2">
          <button
            type="button"
            class="text-xs font-medium transition-colors hover:brightness-125"
            style="color: var(--color-accent);"
            onclick={params.resetAll}
          >
            Reset all
          </button>
        </div>
      {/if}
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
