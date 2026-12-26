<script lang="ts">
  // Appearance settings tab — extracted from SettingsDrawer.svelte.
  // Self-contained: depends only on the `theme` store and bindable color-picker
  // state shared with the drawer-level ColorPickerModal.
  import Check from 'lucide-svelte/icons/check';
  import ChevronDown from 'lucide-svelte/icons/chevron-down';
  import Minus from 'lucide-svelte/icons/minus';
  import Plus from 'lucide-svelte/icons/plus';
  import RotateCcw from 'lucide-svelte/icons/rotate-ccw';
  import { formatZoomPercent, zoomIntentFromKeyEvent } from '$lib/utils/app-zoom';
  import { formatShortcut } from '$lib/utils/platform';
  import {
    theme,
    THEME_DEFAULTS,
    type FontFamily,
    type ModeAppearance,
    type ThemeScheme,
  } from '$lib/stores/theme.svelte';
  import ThemeModeEditor from './ThemeModeEditor.svelte';
  import SettingsPage from './settings/SettingsPage.svelte';

  let {
    showColorPicker = $bindable(false),
    colorPickerTarget = $bindable<'primary' | 'secondary' | 'theme'>('primary'),
    colorPickerScheme = $bindable<ThemeScheme>('dark'),
  }: {
    showColorPicker?: boolean;
    colorPickerTarget?: 'primary' | 'secondary' | 'theme';
    colorPickerScheme?: ThemeScheme;
  } = $props();

  const fontCategories = $derived([...new Set(theme.fonts.map((f) => f.category))]);
  let fontMenuOpen = $state(false);
  let fontQuery = $state('');

  function slotEquals(a: ModeAppearance, b: ModeAppearance): boolean {
    return (
      a.preset === b.preset &&
      a.accent === b.accent &&
      a.secondaryAccent === b.secondaryAccent &&
      a.customAccent?.main === b.customAccent?.main &&
      a.customAccent?.hover === b.customAccent?.hover &&
      a.customSecondaryAccent?.main === b.customSecondaryAccent?.main &&
      a.customSecondaryAccent?.hover === b.customSecondaryAccent?.hover &&
      a.customBaseColor === b.customBaseColor
    );
  }

  const usesDefaults = $derived(
    theme.mode === THEME_DEFAULTS.mode &&
      theme.font === THEME_DEFAULTS.font &&
      theme.zoom === (THEME_DEFAULTS.zoom ?? 1) &&
      slotEquals(theme.dark, THEME_DEFAULTS.dark) &&
      slotEquals(theme.light, THEME_DEFAULTS.light),
  );

  const zoomInHint = formatShortcut('Mod++');
  const zoomOutHint = formatShortcut('Mod+-');
  const zoomResetHint = formatShortcut('Mod+0');
  // Let the +/- keys adjust zoom here too, so the control stays discoverable
  // with the keyboard path the user asked for.
  function handleZoomKeydown(e: KeyboardEvent) {
    const intent = zoomIntentFromKeyEvent(e);
    if (!intent) return;
    e.preventDefault();
    if (intent === 'in') theme.zoomIn();
    else if (intent === 'out') theme.zoomOut();
    else theme.resetZoom();
  }

  function openColorPicker(scheme: ThemeScheme, target: 'primary' | 'secondary') {
    colorPickerScheme = scheme;
    colorPickerTarget = target;
    showColorPicker = true;
  }

  function openCustomThemePicker(scheme: ThemeScheme) {
    colorPickerScheme = scheme;
    colorPickerTarget = 'theme';
    showColorPicker = true;
  }
</script>

<SettingsPage
  title="Appearance"
  description="Changes apply immediately and are saved for this device."
  width="wide"
>
  {#snippet actions()}
    <button
      type="button"
      disabled={usesDefaults}
      onclick={() => theme.reset()}
      class="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--color-border)] px-3 py-1.5 text-xs font-medium text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]/60 disabled:cursor-not-allowed disabled:opacity-40"
    >
      <RotateCcw size={12} /> Restore defaults
    </button>
  {/snippet}

  <section aria-labelledby="appearance-theme-heading">
    <div class="mb-4">
      <h3
        id="appearance-theme-heading"
        class="text-sm font-semibold text-[var(--color-text-primary)]"
      >
        Theme
      </h3>
      <p class="mt-1 text-[13px] text-[var(--color-text-muted)]">
        Pick a mode, then give light and dark their own theme and accents.
      </p>
    </div>
    <ThemeModeEditor onChooseAccent={openColorPicker} onChooseCustomTheme={openCustomThemePicker} />
  </section>

  <section aria-labelledby="appearance-typography-heading">
    <div class="mb-4">
      <h3
        id="appearance-typography-heading"
        class="text-sm font-semibold text-[var(--color-text-primary)]"
      >
        Typography
      </h3>
      <p class="mt-1 text-[13px] text-[var(--color-text-muted)]">
        Choose the font family for the interface.
      </p>
    </div>
    <div class="space-y-4">
      <div class="relative max-w-sm">
        <button
          type="button"
          aria-haspopup="listbox"
          aria-expanded={fontMenuOpen}
          onclick={() => (fontMenuOpen = !fontMenuOpen)}
          class="flex h-10 w-full items-center justify-between gap-2 rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-1)] px-3.5 text-left transition-colors hover:border-[var(--color-border-bright)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]/60"
        >
          <span class="min-w-0">
            <span
              class="block truncate text-sm text-[var(--color-text-primary)]"
              style="font-family: {theme.getFontFamily(theme.font)}"
            >
              {theme.fonts.find((f) => f.id === theme.font)?.label ?? theme.font}
            </span>
          </span>
          <ChevronDown
            size={15}
            class="shrink-0 text-[var(--color-text-muted)] {fontMenuOpen ? 'rotate-180' : ''} transition-transform"
          />
        </button>

        {#if fontMenuOpen}
          <button
            type="button"
            aria-label="Close font menu"
            class="fixed inset-0 z-10 cursor-default"
            onclick={() => (fontMenuOpen = false)}
          ></button>
          <div
            role="listbox"
            aria-label="Font family"
            class="absolute left-0 top-[calc(100%+6px)] z-20 max-h-80 w-full min-w-64 overflow-y-auto rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-1)] p-1.5 shadow-xl"
          >
            <input
              type="search"
              bind:value={fontQuery}
              placeholder="Search fonts…"
              aria-label="Search fonts"
              class="mb-1.5 h-9 w-full rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-0)] px-3 text-xs text-[var(--color-text-primary)] outline-none placeholder:text-[var(--color-text-muted)] focus:border-[var(--color-border-bright)]"
            />
            {#each fontCategories as category (category)}
              {@const visible = theme.fonts.filter(
                (f) =>
                  f.category === category &&
                  (!fontQuery.trim() ||
                    f.label.toLowerCase().includes(fontQuery.trim().toLowerCase())),
              )}
              {#if visible.length}
                <p
                  class="px-2.5 pb-1 pt-2 text-[10px] font-bold uppercase tracking-[0.18em] text-[var(--color-text-muted)]"
                >
                  {category}
                </p>
                {#each visible as f (f.id)}
                  <button
                    type="button"
                    role="option"
                    aria-selected={theme.font === f.id}
                    class="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left transition-colors {theme.font ===
                    f.id
                      ? 'bg-[var(--color-surface-3)]'
                      : 'hover:bg-[var(--color-surface-2)]'}"
                    onclick={() => {
                      theme.setFont(f.id as FontFamily);
                      fontMenuOpen = false;
                      fontQuery = '';
                    }}
                  >
                    <span
                      class="truncate text-sm text-[var(--color-text-primary)]"
                      style="font-family: {theme.getFontFamily(f.id as FontFamily)}"
                    >
                      {f.label}
                    </span>
                    {#if theme.font === f.id}
                      <Check size={13} strokeWidth={3} class="shrink-0 text-[var(--color-accent)]" />
                    {/if}
                  </button>
                {/each}
              {/if}
            {/each}
            {#if !theme.fonts.some(
                (f) => !fontQuery.trim() || f.label.toLowerCase().includes(fontQuery.trim().toLowerCase()),
              )}
              <p class="px-2.5 py-3 text-xs text-[var(--color-text-muted)]">No fonts match “{fontQuery}”.</p>
            {/if}
          </div>
        {/if}
      </div>

      <div
        class="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-1)] px-5 py-4"
        aria-live="polite"
      >
        <p
          class="text-lg leading-snug text-[var(--color-text-primary)]"
          style="font-family: {theme.getFontFamily(theme.font)}"
        >
          Koryphaios — The quick brown fox jumps over the lazy dog.
        </p>
        <p
          class="mt-1 text-[13px] text-[var(--color-text-secondary)]"
          style="font-family: {theme.getFontFamily(theme.font)}"
        >
          AaBbCcDdEeFfGg 0123456789 — preview updates live as you pick.
        </p>
      </div>

      <div
        tabindex="0"
        onkeydown={handleZoomKeydown}
        class="rounded-xl border border-[var(--color-border)] bg-[var(--color-surface-1)] px-5 py-4 outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]/60"
      >
        <div class="flex flex-wrap items-center gap-3">
          <div class="min-w-0 flex-1">
            <p class="text-sm font-medium text-[var(--color-text-primary)]">Interface zoom</p>
            <p class="mt-0.5 text-[13px] text-[var(--color-text-muted)]">
              Scales text, spacing and panels together in your theme.
              {zoomInHint} zooms in, {zoomOutHint} out, {zoomResetHint} resets.
              Pinch with two fingers also works.
            </p>
          </div>
          <button
            type="button"
            aria-label="Zoom out"
            title={`Zoom out (${zoomOutHint})`}
            disabled={theme.zoom <= 0.67}
            onclick={() => theme.zoomOut()}
            class="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-2)] text-[var(--color-text-secondary)] transition-colors hover:text-[var(--color-text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]/60 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Minus size={14} />
          </button>
          <span class="w-12 text-center text-sm font-medium tabular-nums text-[var(--color-text-primary)]" aria-live="polite">
            {formatZoomPercent(theme.zoom)}
          </span>
          <button
            type="button"
            aria-label="Zoom in"
            title={`Zoom in (${zoomInHint})`}
            disabled={theme.zoom >= 2.5}
            onclick={() => theme.zoomIn()}
            class="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--color-border)] bg-[var(--color-surface-2)] text-[var(--color-text-secondary)] transition-colors hover:text-[var(--color-text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]/60 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Plus size={14} />
          </button>
          <button
            type="button"
            onclick={() => theme.resetZoom()}
            disabled={theme.zoom === 1}
            class="inline-flex h-8 items-center gap-1.5 rounded-lg border border-[var(--color-border)] px-3 text-xs font-medium text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-surface-3)] hover:text-[var(--color-text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-accent)]/60 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <RotateCcw size={12} /> 100%
          </button>
        </div>
      </div>
    </div>
  </section>
</SettingsPage>
