// Theme system — per-scheme palettes + accents, fonts, Svelte 5 runes
//
// The config is versioned: v1 (single preset/accent pair, preset 'system' for
// follow-OS) is migrated to v2 (a light slot and a dark slot, each with its own
// preset + primary/secondary accents, plus an explicit mode). 'system' is no
// longer a preset — it is the adaptive mode that resolves to whichever slot
// matches the OS preference.

import { browser } from '$app/environment';
import { apiFetch } from '$lib/api.svelte';
import { isPublicPreview } from '$lib/demo-flags';
import { loadFont } from '$lib/fonts';
import {
  DEFAULT_CUSTOM_BASE_COLOR,
  THEME_PRESETS,
  THEME_SCHEME,
  THEME_PRESET_OPTIONS,
  customThemePresetFor,
  resolveThemePalette,
  type ConcreteThemePreset,
  type ThemePalette,
  type ThemeScheme,
} from '$lib/theme-palette';
import { readableForeground } from '$lib/theme-contrast';
import { apiUrl } from '$lib/utils/api-url';
import { ZOOM_DEFAULT, clampZoom, snapZoom, stepZoom } from '$lib/utils/app-zoom';

export {
  DEFAULT_CUSTOM_BASE_COLOR,
  THEME_PRESETS,
  deriveCustomThemePalette,
  isCustomThemePreset,
  resolveThemePalette,
} from '$lib/theme-palette';
export type { ThemePalette, ThemeScheme } from '$lib/theme-palette';
export type ThemePreset = ConcreteThemePreset;
export type ThemeMode = 'dark' | 'light' | 'system';
export type AccentColor =
  'gold' | 'indigo' | 'cyan' | 'emerald' | 'amber' | 'rose' | 'violet' | 'custom';

export interface CustomAccent {
  main: string;
  hover: string;
}

export interface ModeAppearance {
  preset: ConcreteThemePreset;
  accent: AccentColor;
  secondaryAccent: AccentColor;
  customAccent?: CustomAccent;
  customSecondaryAccent?: CustomAccent;
  customBaseColor?: string;
}

export interface ThemeConfig {
  version: 2;
  mode: ThemeMode;
  font: FontFamily;
  /** App zoom scale (1 = default). Optional: configs written before zoom
   *  existed have no value and normalize to the default. */
  zoom?: number;
  dark: ModeAppearance;
  light: ModeAppearance;
}

/** Legacy (v1) persisted shape — migrated by normalizeConfig. */
interface ThemeConfigV1 {
  preset: ConcreteThemePreset | 'system';
  accent: AccentColor;
  secondaryAccent: AccentColor;
  font: FontFamily;
  customAccent?: CustomAccent;
  customSecondaryAccent?: CustomAccent;
}

export type FontFamily =
  | 'inter'
  | 'geist'
  | 'jetbrains'
  | 'roboto'
  | 'outfit'
  | 'space-grotesk'
  | 'dm-sans'
  | 'plus-jakarta'
  | 'source-code-pro'
  | 'ibm-plex-mono'
  | 'fira-code'
  | 'berkeley-mono'
  | 'source-serif'
  | 'roboto-slab'
  | 'noto-serif'
  | 'lora'
  | 'playfair'
  | 'merriweather'
  | 'open-sans'
  | 'lato'
  | 'montserrat'
  | 'nunito'
  | 'poppins'
  | 'roboto-mono'
  | 'sf-mono';

const ACCENT_COLORS: Record<AccentColor, { main: string; hover: string }> = {
  gold: { main: '#D5B261', hover: '#F3DDB0' },
  indigo: { main: '#6366f1', hover: '#818cf8' },
  cyan: { main: '#06b6d4', hover: '#22d3ee' },
  emerald: { main: '#10b981', hover: '#34d399' },
  amber: { main: '#f59e0b', hover: '#fbbf24' },
  rose: { main: '#f43f5e', hover: '#fb7185' },
  violet: { main: '#8b5cf6', hover: '#a78bfa' },
  custom: { main: '#D5B261', hover: '#F3DDB0' },
};

const FONT_FAMILIES: Record<FontFamily, string> = {
  inter: "'Inter', -apple-system, BlinkMacSystemFont, sans-serif",
  geist: "'Geist Sans', 'Inter', -apple-system, sans-serif",
  jetbrains: "'JetBrains Mono', 'SF Mono', monospace",
  roboto: "'Roboto', -apple-system, BlinkMacSystemFont, sans-serif",
  outfit: "'Outfit', 'Inter', sans-serif",
  'space-grotesk': "'Space Grotesk', 'Inter', sans-serif",
  'dm-sans': "'DM Sans', 'Inter', sans-serif",
  'plus-jakarta': "'Plus Jakarta Sans', 'Inter', sans-serif",
  'source-code-pro': "'Source Code Pro', 'SF Mono', monospace",
  'ibm-plex-mono': "'IBM Plex Mono', 'SF Mono', monospace",
  'fira-code': "'Fira Code', 'JetBrains Mono', monospace",
  'berkeley-mono': "'Berkeley Mono', 'JetBrains Mono', 'SF Mono', monospace",
  'source-serif': "'Source Serif 4', Georgia, 'Times New Roman', serif",
  'roboto-slab': "'Roboto Slab', 'Roboto', Georgia, serif",
  'noto-serif': "'Noto Serif', Georgia, 'Times New Roman', serif",
  lora: "'Lora', Georgia, 'Times New Roman', serif",
  playfair: "'Playfair Display', Georgia, 'Times New Roman', serif",
  merriweather: "'Merriweather', Georgia, 'Times New Roman', serif",
  'open-sans': "'Open Sans', -apple-system, BlinkMacSystemFont, sans-serif",
  lato: "'Lato', -apple-system, BlinkMacSystemFont, sans-serif",
  montserrat: "'Montserrat', -apple-system, BlinkMacSystemFont, sans-serif",
  nunito: "'Nunito', -apple-system, BlinkMacSystemFont, sans-serif",
  poppins: "'Poppins', -apple-system, BlinkMacSystemFont, sans-serif",
  'roboto-mono': "'Roboto Mono', 'SF Mono', monospace",
  'sf-mono': "'SF Mono', 'JetBrains Mono', ui-monospace, monospace",
};

export const THEME_DEFAULTS: ThemeConfig = {
  version: 2,
  mode: 'system',
  font: 'inter',
  zoom: ZOOM_DEFAULT,
  dark: { preset: 'kintsugi', accent: 'gold', secondaryAccent: 'gold' },
  light: { preset: 'kintsugi-light', accent: 'gold', secondaryAccent: 'gold' },
};

/** Convert #RRGGBB to an RGB triplet for alpha-blended CSS variables. */
function hexToRgb(hex: string): string {
  const match = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex.trim());
  if (!match) return '213, 178, 97';
  return `${parseInt(match[1], 16)}, ${parseInt(match[2], 16)}, ${parseInt(match[3], 16)}`;
}

const isHex = (value: unknown): value is string =>
  typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value.trim());

function normalizeCustomAccent(value: unknown): CustomAccent | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const candidate = value as Partial<CustomAccent>;
  if (!isHex(candidate.main) || !isHex(candidate.hover)) return undefined;
  return { main: candidate.main.toUpperCase(), hover: candidate.hover.toUpperCase() };
}

function normalizeCustomBaseColor(value: unknown): string | undefined {
  if (!isHex(value)) return undefined;
  return value.trim().toUpperCase();
}

function normalizeSlot(
  value: unknown,
  scheme: ThemeScheme,
  fallback: ModeAppearance,
): ModeAppearance {
  if (!value || typeof value !== 'object') return { ...fallback };
  const candidate = value as Partial<ModeAppearance>;
  const preset =
    typeof candidate.preset === 'string' &&
    candidate.preset in THEME_PRESETS &&
    THEME_SCHEME[candidate.preset as ConcreteThemePreset] === scheme
      ? (candidate.preset as ConcreteThemePreset)
      : fallback.preset;
  const accent =
    typeof candidate.accent === 'string' && candidate.accent in ACCENT_COLORS
      ? (candidate.accent as AccentColor)
      : fallback.accent;
  const secondaryAccent =
    typeof candidate.secondaryAccent === 'string' && candidate.secondaryAccent in ACCENT_COLORS
      ? (candidate.secondaryAccent as AccentColor)
      : candidate.accent && candidate.accent in ACCENT_COLORS
        ? (candidate.accent as AccentColor)
        : fallback.secondaryAccent;
  return {
    preset,
    accent,
    secondaryAccent,
    customAccent: normalizeCustomAccent(candidate.customAccent) ?? fallback.customAccent,
    customSecondaryAccent:
      normalizeCustomAccent(candidate.customSecondaryAccent) ??
      (candidate.secondaryAccent ? undefined : normalizeCustomAccent(candidate.customAccent)) ??
      fallback.customSecondaryAccent,
    customBaseColor:
      normalizeCustomBaseColor(candidate.customBaseColor) ?? fallback.customBaseColor,
  };
}

function normalizeFont(value: unknown, fallback: FontFamily): FontFamily {
  return typeof value === 'string' && value in FONT_FAMILIES ? (value as FontFamily) : fallback;
}

/** Persisted zoom: absent (older config) or invalid means the default. Pinch
 *  results snap to the nearest step so a later keyboard step is predictable. */
function normalizeZoom(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return clampZoom(fallback);
  }
  return snapZoom(value);
}

function normalizeConfig(value: unknown, fallback: ThemeConfig = THEME_DEFAULTS): ThemeConfig {
  if (!value || typeof value !== 'object') {
    return { ...fallback, dark: { ...fallback.dark }, light: { ...fallback.light } };
  }
  const candidate = value as Record<string, unknown>;

  // v2: explicit mode + per-scheme slots.
  if (candidate.mode === 'dark' || candidate.mode === 'light' || candidate.mode === 'system') {
    return {
      version: 2,
      mode: candidate.mode,
      font: normalizeFont(candidate.font, fallback.font),
      zoom: normalizeZoom(candidate.zoom, fallback.zoom ?? ZOOM_DEFAULT),
      dark: normalizeSlot(candidate.dark, 'dark', fallback.dark),
      light: normalizeSlot(candidate.light, 'light', fallback.light),
    };
  }

  // v1 migration: single preset (+ 'system') and one accent pair.
  if (typeof candidate.preset === 'string') {
    const legacy = candidate as unknown as Partial<ThemeConfigV1>;
    const slotSource = {
      accent: legacy.accent,
      secondaryAccent: legacy.secondaryAccent,
      customAccent: legacy.customAccent,
      customSecondaryAccent: legacy.customSecondaryAccent,
    };
    const font = normalizeFont(legacy.font, fallback.font);
    const zoom = normalizeZoom(candidate.zoom, fallback.zoom ?? ZOOM_DEFAULT);
    if (legacy.preset === 'system') {
      return {
        version: 2,
        mode: 'system',
        font,
        zoom,
        dark: normalizeSlot({ ...slotSource, preset: 'kintsugi' }, 'dark', fallback.dark),
        light: normalizeSlot({ ...slotSource, preset: 'light' }, 'light', fallback.light),
      };
    }
    const scheme =
      typeof legacy.preset === 'string' && legacy.preset in THEME_PRESETS
        ? THEME_SCHEME[legacy.preset as ConcreteThemePreset]
        : undefined;
    if (scheme === 'light') {
      return {
        version: 2,
        mode: 'light',
        font,
        zoom,
        dark: { ...fallback.dark },
        light: normalizeSlot({ ...slotSource, preset: legacy.preset }, 'light', fallback.light),
      };
    }
    if (scheme === 'dark') {
      return {
        version: 2,
        mode: 'dark',
        font,
        zoom,
        dark: normalizeSlot({ ...slotSource, preset: legacy.preset }, 'dark', fallback.dark),
        light: { ...fallback.light },
      };
    }
  }

  return { ...fallback, dark: { ...fallback.dark }, light: { ...fallback.light } };
}

function createThemeStore() {
  const defaults = THEME_DEFAULTS;

  let savedConfig: ThemeConfig = defaults;
  if (browser) {
    try {
      const stored = localStorage.getItem('koryphaios-theme');
      if (stored) savedConfig = normalizeConfig(JSON.parse(stored));
    } catch (err) {
      console.debug('Failed to parse saved theme:', err);
    }
  }

  let mode = $state<ThemeMode>(savedConfig.mode);
  let font = $state<FontFamily>(savedConfig.font);
  let zoom = $state<number>(normalizeZoom(savedConfig.zoom, ZOOM_DEFAULT));
  let dark = $state<ModeAppearance>({ ...savedConfig.dark });
  let light = $state<ModeAppearance>({ ...savedConfig.light });
  let backendHydrated = false;
  let mutationRevision = 0;
  /**
   * The light-scheme media query, or null where `matchMedia` is unavailable
   * (SSR, jsdom, embedded webviews). Absent a query, the system is treated as
   * "not light" so the dark scheme stays the default.
   */
  function lightSchemeQuery(): MediaQueryList | null {
    if (!browser || typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return null;
    }
    return window.matchMedia('(prefers-color-scheme: light)') ?? null;
  }

  function prefersLight(): boolean {
    return lightSchemeQuery()?.matches === true;
  }

  let systemPrefersLight = $state(prefersLight());

  function systemScheme(): ThemeScheme {
    void systemPrefersLight;
    if (prefersLight()) return 'light';
    return 'dark';
  }

  function slotFor(scheme: ThemeScheme): ModeAppearance {
    return scheme === 'light' ? light : dark;
  }

  function activeScheme(): ThemeScheme {
    // The public preview always renders the dark Kintsugi theme so the embedded
    // app matches the website and the light theme's tan fills never look like
    // highlighted text.
    if (isPublicPreview) return 'dark';
    return mode === 'system' ? systemScheme() : mode;
  }

  function accentValue(slot: ModeAppearance, which: 'primary' | 'secondary') {
    const id = which === 'primary' ? slot.accent : slot.secondaryAccent;
    const custom = which === 'primary' ? slot.customAccent : slot.customSecondaryAccent;
    if (id === 'custom' && custom) return custom;
    return ACCENT_COLORS[id] ?? ACCENT_COLORS.gold;
  }

  function applyToDOM() {
    if (!browser) return;

    const slot = slotFor(activeScheme());
    const vars = resolveThemePalette(slot.preset, slot.customBaseColor);
    if (!vars) return;
    const accentVars = accentValue(slot, 'primary');
    const secondaryAccentVars = accentValue(slot, 'secondary');
    const root = document.documentElement;

    for (const [key, value] of Object.entries(vars)) root.style.setProperty(key, value);
    root.style.setProperty('--color-accent', accentVars.main);
    root.style.setProperty('--color-accent-hover', accentVars.hover);
    root.style.setProperty('--color-accent-rgb', hexToRgb(accentVars.main));
    root.style.setProperty('--color-on-accent', readableForeground(accentVars.main));
    root.style.setProperty('--color-accent-secondary', secondaryAccentVars.main);
    root.style.setProperty('--color-accent-secondary-hover', secondaryAccentVars.hover);
    root.style.setProperty('--color-accent-secondary-rgb', hexToRgb(secondaryAccentVars.main));
    root.style.setProperty(
      '--color-on-accent-secondary',
      readableForeground(secondaryAccentVars.main),
    );
    root.style.setProperty(
      '--color-on-success',
      readableForeground(vars['--color-success'] ?? '#22c55e'),
    );
    root.style.setProperty('--font-sans', FONT_FAMILIES[font]);

    // App zoom scales the root font size (so every rem-based Tailwind layout
    // value grows together) and multiplies the px design tokens, so spacing,
    // sizes, radii and the layout constants follow the same scale. Themes and
    // accents are untouched — only the measurements move.
    const z = clampZoom(zoom);
    root.style.setProperty('--app-zoom', String(z));
    root.style.fontSize = z === 1 ? '' : `${(16 * z).toFixed(2)}px`;
    const scaled = (base: number) => `${(base * z).toFixed(2)}px`;
    for (const [token, px] of [
      ['--space-1', 4],
      ['--space-2', 8],
      ['--space-3', 12],
      ['--space-4', 16],
      ['--space-5', 20],
      ['--space-6', 24],
      ['--space-8', 32],
      ['--space-10', 40],
      ['--space-12', 48],
      ['--space-16', 64],
      ['--space-20', 80],
      ['--space-24', 96],
      ['--size-1', 4],
      ['--size-2', 8],
      ['--size-3', 12],
      ['--size-4', 16],
      ['--size-5', 20],
      ['--size-6', 24],
      ['--size-7', 28],
      ['--size-8', 32],
      ['--size-9', 36],
      ['--size-10', 40],
      ['--size-11', 44],
      ['--size-12', 48],
      ['--size-14', 56],
      ['--size-16', 64],
      ['--size-20', 80],
      ['--size-24', 96],
      ['--size-32', 128],
      ['--size-40', 160],
      ['--size-48', 192],
      ['--size-56', 224],
      ['--size-64', 256],
      ['--radius-sm', 4],
      ['--radius-md', 8],
      ['--radius-lg', 10],
      ['--radius-xl', 14],
      ['--radius-2xl', 18],
      ['--text-xs', 11],
      ['--text-sm', 13],
      ['--text-base', 14],
      ['--text-md', 14],
      ['--text-lg', 16],
      ['--text-xl', 18],
      ['--text-2xl', 20],
      ['--sidebar-width-collapsed', 40],
      ['--header-height', 52],
      ['--footer-height', 56],
      ['--drawer-width', 360],
    ] as const) {
      root.style.setProperty(token, scaled(px));
    }

    const scheme = THEME_SCHEME[slot.preset];
    root.setAttribute('data-theme', scheme);
    root.style.colorScheme = scheme;
  }

  function snapshot(): ThemeConfig {
    return {
      version: 2,
      mode,
      font,
      zoom,
      dark: { ...dark },
      light: { ...light },
    };
  }

  async function persistToBackend(config: ThemeConfig = snapshot()) {
    if (!browser) return;
    try {
      const response = await apiFetch(apiUrl('/api/appearance'), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(config),
      });
      if (!response.ok) {
        console.debug(`Appearance settings backend write returned ${response.status}`);
      }
    } catch (err) {
      console.debug('Failed to persist appearance settings to backend:', err);
    }
  }

  async function hydrateFromBackend() {
    if (!browser || backendHydrated) return;
    const revisionAtStart = mutationRevision;
    try {
      const response = await apiFetch(apiUrl('/api/appearance'));
      if (!response.ok) return;
      const payload = (await response.json()) as { ok?: boolean; data?: unknown };
      if (!payload.ok) return;

      if (revisionAtStart !== mutationRevision) {
        backendHydrated = true;
        await persistToBackend();
        return;
      }

      if (payload.data) {
        const next = normalizeConfig(payload.data, snapshot());
        mode = next.mode;
        font = next.font;
        zoom = next.zoom ?? ZOOM_DEFAULT;
        dark = { ...next.dark };
        light = { ...next.light };
        localStorage.setItem('koryphaios-theme', JSON.stringify(snapshot()));
        applyToDOM();
        void loadFont(font);
      } else {
        await persistToBackend();
      }
      backendHydrated = true;
    } catch (err) {
      console.debug('Failed to load appearance settings from backend:', err);
    }
  }

  function save() {
    mutationRevision += 1;
    if (browser) {
      localStorage.setItem('koryphaios-theme', JSON.stringify(snapshot()));
    }
    applyToDOM();
    if (browser) void persistToBackend();
  }

  function mutateSlot(
    scheme: ThemeScheme,
    which: 'primary' | 'secondary',
    accentId: AccentColor,
    custom?: CustomAccent,
  ) {
    const slot = scheme === 'light' ? light : dark;
    if (which === 'primary') {
      slot.accent = accentId;
      if (custom) slot.customAccent = custom;
    } else {
      slot.secondaryAccent = accentId;
      if (custom) slot.customSecondaryAccent = custom;
    }
    save();
  }

  return {
    get mode() {
      return mode;
    },
    get activeScheme(): ThemeScheme {
      return activeScheme();
    },
    get preset(): ConcreteThemePreset {
      return slotFor(activeScheme()).preset;
    },
    get accent() {
      return slotFor(activeScheme()).accent;
    },
    get secondaryAccent() {
      return slotFor(activeScheme()).secondaryAccent;
    },
    get font() {
      return font;
    },
    get zoom() {
      return zoom;
    },
    get customAccent() {
      return slotFor(activeScheme()).customAccent;
    },
    get customSecondaryAccent() {
      return slotFor(activeScheme()).customSecondaryAccent;
    },
    get dark(): ModeAppearance {
      return { ...dark };
    },
    get light(): ModeAppearance {
      return { ...light };
    },
    get config(): ThemeConfig {
      return snapshot();
    },
    get isDark() {
      return activeScheme() === 'dark';
    },
    get renderKey(): string {
      const scheme = activeScheme();
      const slot = slotFor(scheme);
      return `${scheme}:${slot.preset}:${slot.customBaseColor ?? ''}:${slot.accent}:${slot.customAccent?.main ?? ''}:${slot.secondaryAccent}:${slot.customSecondaryAccent?.main ?? ''}:${font}:${zoom}`;
    },

    setMode(value: ThemeMode) {
      mode = value;
      save();
    },
    setPreset(value: ConcreteThemePreset) {
      const scheme = THEME_SCHEME[value];
      if (!scheme) return;
      slotFor(scheme).preset = value;
      if (scheme !== activeScheme()) mode = scheme;
      save();
    },
    setModePreset(scheme: ThemeScheme, value: ConcreteThemePreset) {
      if (THEME_SCHEME[value] !== scheme) return;
      slotFor(scheme).preset = value;
      save();
    },
    setModeCustomTheme(scheme: ThemeScheme, baseColor: string) {
      const normalized = normalizeCustomBaseColor(baseColor);
      if (!normalized) return;
      const slot = slotFor(scheme);
      slot.preset = customThemePresetFor(scheme);
      slot.customBaseColor = normalized;
      save();
    },
    setAccent(value: AccentColor) {
      mutateSlot(activeScheme(), 'primary', value);
    },
    setSecondaryAccent(value: AccentColor) {
      mutateSlot(activeScheme(), 'secondary', value);
    },
    setCustomAccent(value: CustomAccent) {
      mutateSlot(activeScheme(), 'primary', 'custom', value);
    },
    setCustomSecondaryAccent(value: CustomAccent) {
      mutateSlot(activeScheme(), 'secondary', 'custom', value);
    },
    setModeAccent(scheme: ThemeScheme, which: 'primary' | 'secondary', value: AccentColor) {
      mutateSlot(scheme, which, value);
    },
    setModeCustomAccent(scheme: ThemeScheme, which: 'primary' | 'secondary', value: CustomAccent) {
      mutateSlot(scheme, which, 'custom', value);
    },
    setFont(value: FontFamily) {
      font = value;
      save();
      void loadFont(value);
    },
    setZoom(value: number) {
      zoom = snapZoom(value);
      save();
    },
    zoomIn() {
      zoom = stepZoom(zoom, 1);
      save();
    },
    zoomOut() {
      zoom = stepZoom(zoom, -1);
      save();
    },
    resetZoom() {
      zoom = ZOOM_DEFAULT;
      if (browser) applyToDOM();
      if (browser) localStorage.setItem('koryphaios-theme', JSON.stringify(snapshot()));
      if (browser) void persistToBackend();
    },

    reset() {
      mode = defaults.mode;
      font = defaults.font;
      zoom = defaults.zoom ?? ZOOM_DEFAULT;
      dark = { ...defaults.dark };
      light = { ...defaults.light };
      save();
      void loadFont(defaults.font);
    },

    modeAppearance(scheme: ThemeScheme): ModeAppearance {
      return { ...slotFor(scheme) };
    },
    accentFor(scheme: ThemeScheme, which: 'primary' | 'secondary') {
      return accentValue(slotFor(scheme), which);
    },
    presetsFor(scheme: ThemeScheme) {
      return THEME_PRESET_OPTIONS.filter((option) => option.scheme === scheme);
    },
    paletteFor(preset: ConcreteThemePreset, customBaseColor?: string): ThemePalette | undefined {
      if (!(preset in THEME_PRESETS)) return undefined;
      return resolveThemePalette(preset, customBaseColor);
    },
    customBaseColorFor(scheme: ThemeScheme): string {
      return slotFor(scheme).customBaseColor ?? DEFAULT_CUSTOM_BASE_COLOR[scheme];
    },

    get presets(): Array<{ id: ConcreteThemePreset; label: string; scheme: ThemeScheme }> {
      return THEME_PRESET_OPTIONS;
    },
    get accents(): Array<{ id: AccentColor; label: string; color: string }> {
      return [
        { id: 'gold', label: 'Kintsugi Gold', color: '#D5B261' },
        { id: 'indigo', label: 'Indigo', color: '#6366f1' },
        { id: 'cyan', label: 'Cyan', color: '#06b6d4' },
        { id: 'emerald', label: 'Emerald', color: '#10b981' },
        { id: 'amber', label: 'Amber', color: '#f59e0b' },
        { id: 'rose', label: 'Rose', color: '#f43f5e' },
        { id: 'violet', label: 'Violet', color: '#8b5cf6' },
      ];
    },
    get currentAccent(): { main: string; hover: string } {
      return accentValue(slotFor(activeScheme()), 'primary');
    },
    get currentSecondaryAccent(): { main: string; hover: string } {
      return accentValue(slotFor(activeScheme()), 'secondary');
    },
    get fonts(): Array<{ id: FontFamily; label: string; category: string }> {
      // Alphabetical within each category, Google-Docs style. Families fall
      // back to installed system fonts of the same class when not bundled.
      return [
        { id: 'geist', label: 'Geist', category: 'Sans Serif' },
        { id: 'inter', label: 'Inter', category: 'Sans Serif' },
        { id: 'lato', label: 'Lato', category: 'Sans Serif' },
        { id: 'montserrat', label: 'Montserrat', category: 'Sans Serif' },
        { id: 'nunito', label: 'Nunito', category: 'Sans Serif' },
        { id: 'open-sans', label: 'Open Sans', category: 'Sans Serif' },
        { id: 'outfit', label: 'Outfit', category: 'Sans Serif' },
        { id: 'poppins', label: 'Poppins', category: 'Sans Serif' },
        { id: 'roboto', label: 'Roboto', category: 'Sans Serif' },
        { id: 'space-grotesk', label: 'Space Grotesk', category: 'Sans Serif' },
        { id: 'dm-sans', label: 'DM Sans', category: 'Sans Serif' },
        { id: 'plus-jakarta', label: 'Plus Jakarta Sans', category: 'Sans Serif' },
        { id: 'lora', label: 'Lora', category: 'Serif' },
        { id: 'merriweather', label: 'Merriweather', category: 'Serif' },
        { id: 'noto-serif', label: 'Noto Serif', category: 'Serif' },
        { id: 'playfair', label: 'Playfair Display', category: 'Serif' },
        { id: 'roboto-slab', label: 'Roboto Slab', category: 'Serif' },
        { id: 'source-serif', label: 'Source Serif', category: 'Serif' },
        { id: 'berkeley-mono', label: 'Berkeley Mono', category: 'Monospace' },
        { id: 'fira-code', label: 'Fira Code', category: 'Monospace' },
        { id: 'ibm-plex-mono', label: 'IBM Plex Mono', category: 'Monospace' },
        { id: 'jetbrains', label: 'JetBrains Mono', category: 'Monospace' },
        { id: 'roboto-mono', label: 'Roboto Mono', category: 'Monospace' },
        { id: 'sf-mono', label: 'SF Mono', category: 'Monospace' },
        { id: 'source-code-pro', label: 'Source Code Pro', category: 'Monospace' },
      ];
    },
    getFontFamily(id: FontFamily): string {
      return FONT_FAMILIES[id];
    },

    init() {
      if (!browser) return;
      const media = lightSchemeQuery();
      systemPrefersLight = media?.matches === true;
      applyToDOM();
      void hydrateFromBackend();
      if (!media) return;
      const handler = () => {
        systemPrefersLight = media.matches === true;
        if (mode === 'system') applyToDOM();
      };
      if (typeof media.addEventListener === 'function') {
        media.addEventListener('change', handler);
        return () => media.removeEventListener('change', handler);
      }
      if (typeof media.addListener === 'function') {
        // Safari < 14 only exposes the deprecated listener API.
        media.addListener(handler);
        return () => media.removeListener(handler);
      }
      return undefined;
    },
  };
}

export const theme = createThemeStore();
