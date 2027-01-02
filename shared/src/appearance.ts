// One persisted appearance contract for the picker, the settings API and agent edits.
export type ThemeScheme = 'dark' | 'light';
/** Which system color-scheme each preset renders. */
export const THEME_SCHEME = {
  kintsugi: 'dark',
  midnight: 'dark',
  nord: 'dark',
  dracula: 'dark',
  catppuccin: 'dark',
  gruvbox: 'dark',
  tokyo: 'dark',
  solarized: 'dark',
  obsidian: 'dark',
  espresso: 'dark',
  everforest: 'dark',
  'rose-pine': 'dark',
  bordeaux: 'dark',
  cobalt: 'dark',
  amethyst: 'dark',
  'custom-dark': 'dark',
  'kintsugi-light': 'light',
  light: 'light',
  'nord-light': 'light',
  'tokyo-day': 'light',
  lagoon: 'light',
  'everforest-light': 'light',
  'gruvbox-light': 'light',
  'rose-pine-dawn': 'light',
  'catppuccin-latte': 'light',
  coffee: 'light',
  apricot: 'light',
  mint: 'light',
  sakura: 'light',
  cerulean: 'light',
  'slate-mist': 'light',
  'custom-light': 'light',
} as const satisfies Record<string, ThemeScheme>;

export type ConcreteThemePreset = keyof typeof THEME_SCHEME;
export const APPEARANCE_FONTS = [
  'inter',
  'geist',
  'jetbrains',
  'roboto',
  'outfit',
  'space-grotesk',
  'dm-sans',
  'plus-jakarta',
  'source-code-pro',
  'ibm-plex-mono',
  'fira-code',
  'berkeley-mono',
  'source-serif',
  'roboto-slab',
  'noto-serif',
  'lora',
  'playfair',
  'merriweather',
  'open-sans',
  'lato',
  'montserrat',
  'nunito',
  'poppins',
  'roboto-mono',
  'sf-mono',
] as const;
export type FontFamily = (typeof APPEARANCE_FONTS)[number];
export const APPEARANCE_ACCENTS = [
  'gold',
  'indigo',
  'cyan',
  'emerald',
  'amber',
  'rose',
  'violet',
  'custom',
] as const;
export type ThemeMode = 'dark' | 'light' | 'system';
export type AccentColor = (typeof APPEARANCE_ACCENTS)[number];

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
  /** Absolute webview scale. The interface shows it relative to zoomBaseline. */
  zoom?: number;
  /** Older settings used 1 as the default and did not record a baseline. */
  zoomBaseline?: number;
  dark: ModeAppearance;
  light: ModeAppearance;
}

/** Legacy (v1) persisted shape — migrated by normalizeAppearance. */
interface ThemeConfigV1 {
  preset: ConcreteThemePreset | 'system';
  accent: AccentColor;
  secondaryAccent: AccentColor;
  font: FontFamily;
  customAccent?: CustomAccent;
  customSecondaryAccent?: CustomAccent;
}

export const ZOOM_DEFAULT = 0.65;
export const ZOOM_MIN = 0.325;
export const ZOOM_MAX = 2.5;

/** Discrete steps used by keyboard zoom and the appearance stepper. */
export const ZOOM_STEPS: readonly number[] = [
  ...[50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 175, 200, 225, 250, 300, 350].map(
    (percent) => toZoomScale(percent),
  ),
  ZOOM_MAX,
];

export function toZoomScale(percent: number): number {
  return Number(((percent / 100) * ZOOM_DEFAULT).toFixed(6));
}

export function clampZoom(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return ZOOM_DEFAULT;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, value));
}

export const THEME_DEFAULTS: ThemeConfig = {
  version: 2,
  mode: 'system',
  font: 'inter',
  zoom: ZOOM_DEFAULT,
  zoomBaseline: ZOOM_DEFAULT,
  dark: { preset: 'kintsugi', accent: 'gold', secondaryAccent: 'gold' },
  light: { preset: 'kintsugi-light', accent: 'gold', secondaryAccent: 'gold' },
};

const isHex = (value: unknown): value is string =>
  typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value.trim());

function normalizeCustomAccent(value: unknown): CustomAccent | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const candidate = value as Partial<CustomAccent>;
  if (!isHex(candidate.main) || !isHex(candidate.hover)) return undefined;
  return { main: candidate.main.toUpperCase(), hover: candidate.hover.toUpperCase() };
}

export function normalizeCustomBaseColor(value: unknown): string | undefined {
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
    Object.hasOwn(THEME_SCHEME, candidate.preset) &&
    THEME_SCHEME[candidate.preset as ConcreteThemePreset] === scheme
      ? (candidate.preset as ConcreteThemePreset)
      : fallback.preset;
  const accent =
    typeof candidate.accent === 'string' && APPEARANCE_ACCENTS.includes(candidate.accent)
      ? (candidate.accent as AccentColor)
      : fallback.accent;
  const secondaryAccent =
    typeof candidate.secondaryAccent === 'string' &&
    APPEARANCE_ACCENTS.includes(candidate.secondaryAccent)
      ? (candidate.secondaryAccent as AccentColor)
      : candidate.accent && APPEARANCE_ACCENTS.includes(candidate.accent)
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
  return typeof value === 'string' && APPEARANCE_FONTS.includes(value as FontFamily)
    ? (value as FontFamily)
    : fallback;
}

/** Keep custom percentages across reloads. */
export function normalizeZoom(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return clampZoom(fallback);
  }
  return clampZoom(value);
}

export function normalizeAppearance(
  value: unknown,
  fallback: ThemeConfig = THEME_DEFAULTS,
): ThemeConfig {
  if (!value || typeof value !== 'object') {
    return { ...fallback, dark: { ...fallback.dark }, light: { ...fallback.light } };
  }
  const candidate = value as Record<string, unknown>;
  const zoom =
    candidate.zoom === 1 && candidate.zoomBaseline === undefined
      ? ZOOM_DEFAULT
      : normalizeZoom(candidate.zoom, fallback.zoom ?? ZOOM_DEFAULT);

  // v2: explicit mode + per-scheme slots.
  if (candidate.mode === 'dark' || candidate.mode === 'light' || candidate.mode === 'system') {
    return {
      version: 2,
      mode: candidate.mode,
      font: normalizeFont(candidate.font, fallback.font),
      zoom,
      zoomBaseline: ZOOM_DEFAULT,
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
    if (legacy.preset === 'system') {
      return {
        version: 2,
        mode: 'system',
        font,
        zoom,
        zoomBaseline: ZOOM_DEFAULT,
        dark: normalizeSlot({ ...slotSource, preset: 'kintsugi' }, 'dark', fallback.dark),
        light: normalizeSlot({ ...slotSource, preset: 'light' }, 'light', fallback.light),
      };
    }
    const scheme =
      typeof legacy.preset === 'string' && Object.hasOwn(THEME_SCHEME, legacy.preset)
        ? THEME_SCHEME[legacy.preset as ConcreteThemePreset]
        : undefined;
    if (scheme === 'light') {
      return {
        version: 2,
        mode: 'light',
        font,
        zoom,
        zoomBaseline: ZOOM_DEFAULT,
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
        zoomBaseline: ZOOM_DEFAULT,
        dark: normalizeSlot({ ...slotSource, preset: legacy.preset }, 'dark', fallback.dark),
        light: { ...fallback.light },
      };
    }
  }

  return { ...fallback, dark: { ...fallback.dark }, light: { ...fallback.light } };
}
