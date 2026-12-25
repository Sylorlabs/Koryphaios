import { contrastRatio } from './theme-contrast';

export type ConcreteThemePreset =
  | 'kintsugi'
  | 'midnight'
  | 'nord'
  | 'dracula'
  | 'catppuccin'
  | 'gruvbox'
  | 'tokyo'
  | 'solarized'
  | 'obsidian'
  | 'espresso'
  | 'everforest'
  | 'rose-pine'
  | 'bordeaux'
  | 'cobalt'
  | 'amethyst'
  | 'custom-dark'
  | 'kintsugi-light'
  | 'light'
  | 'nord-light'
  | 'tokyo-day'
  | 'lagoon'
  | 'everforest-light'
  | 'gruvbox-light'
  | 'rose-pine-dawn'
  | 'catppuccin-latte'
  | 'coffee'
  | 'apricot'
  | 'mint'
  | 'sakura'
  | 'cerulean'
  | 'slate-mist'
  | 'custom-light';

export type CustomThemePreset = 'custom-dark' | 'custom-light';

export type ThemeScheme = 'dark' | 'light';

export type ThemePalette = Record<string, string>;

/** Default base colors used when a Custom theme slot has no saved color yet. */
export const DEFAULT_CUSTOM_BASE_COLOR: Record<ThemeScheme, string> = {
  dark: '#2B4C7E',
  light: '#C9DCF2',
};

/** Return whether a theme preset ID represents a user-customized palette. */
export function isCustomThemePreset(preset: string): preset is CustomThemePreset {
  return preset === 'custom-dark' || preset === 'custom-light';
}

/** Return the custom theme preset ID corresponding to a color scheme. */
export function customThemePresetFor(scheme: ThemeScheme): CustomThemePreset {
  return scheme === 'light' ? 'custom-light' : 'custom-dark';
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function parseHexRgb(hex: string): [number, number, number] | null {
  const match = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!match) return null;
  return [
    parseInt(match[1].slice(0, 2), 16),
    parseInt(match[1].slice(2, 4), 16),
    parseInt(match[1].slice(4, 6), 16),
  ];
}

function rgbToHex(r: number, g: number, b: number): string {
  return (
    '#' +
    [r, g, b]
      .map((channel) => clamp(Math.round(channel), 0, 255).toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase()
  );
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  let h = 0;
  if (max === rn) h = ((gn - bn) / d) % 6;
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  return [h, s, l];
}

function hslToHex(h: number, s: number, l: number): string {
  const hue = ((h % 360) + 360) % 360;
  const sat = clamp(s, 0, 1);
  const light = clamp(l, 0, 1);
  const c = (1 - Math.abs(2 * light - 1)) * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = light - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hue < 60) [r, g, b] = [c, x, 0];
  else if (hue < 120) [r, g, b] = [x, c, 0];
  else if (hue < 180) [r, g, b] = [0, c, x];
  else if (hue < 240) [r, g, b] = [0, x, c];
  else if (hue < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return rgbToHex((r + m) * 255, (g + m) * 255, (b + m) * 255);
}

/**
 * Find a hex color along the target hue/saturation that satisfies a minimum
 * WCAG contrast ratio against every provided background hex.
 */
function ensureContrastHex(
  h: number,
  s: number,
  initialL: number,
  direction: 'lighter' | 'darker',
  backgrounds: readonly string[],
  minRatio: number,
): string {
  const step = direction === 'lighter' ? 0.01 : -0.01;
  let l = clamp(initialL, 0, 1);
  for (let i = 0; i <= 100; i += 1) {
    const candidate = hslToHex(h, s, l);
    const passes = backgrounds.every((bg) => (contrastRatio(candidate, bg) ?? 0) >= minRatio);
    if (passes) return candidate;
    l = clamp(l + step, 0, 1);
    if ((direction === 'lighter' && l >= 1) || (direction === 'darker' && l <= 0)) break;
  }
  return direction === 'lighter' ? '#FFFFFF' : '#000000';
}

const LIGHT_STATUS_TOKENS = {
  '--color-success': '#15803d',
  '--color-success-bg': 'rgba(21, 128, 61, 0.12)',
  '--color-error': '#b91c1c',
  '--color-error-bg': 'rgba(185, 28, 28, 0.12)',
  '--color-warning': '#b45309',
  '--color-warning-bg': 'rgba(180, 83, 9, 0.12)',
  '--color-info': '#1d4ed8',
  '--color-info-bg': 'rgba(29, 78, 216, 0.12)',
  '--color-added': '#15803d',
  '--color-removed': '#b91c1c',
  '--color-modified': '#b45309',
} as const;

const DARK_STATUS_TOKENS = {
  '--color-success': '#4ade80',
  '--color-success-bg': 'rgba(74, 222, 128, 0.15)',
  '--color-error': '#f87171',
  '--color-error-bg': 'rgba(248, 113, 113, 0.15)',
  '--color-warning': '#fbbf24',
  '--color-warning-bg': 'rgba(251, 191, 36, 0.15)',
  '--color-info': '#60a5fa',
  '--color-info-bg': 'rgba(96, 165, 250, 0.15)',
  '--color-added': '#4ade80',
  '--color-removed': '#f87171',
  '--color-modified': '#fbbf24',
} as const;

/**
 * Derive a complete 5-surface, WCAG AA-compliant application palette from any
 * picked hex color while clamping elevation lightness into the requested scheme.
 */
export function deriveCustomThemePalette(baseHex: string, scheme: ThemeScheme): ThemePalette {
  const fallback = DEFAULT_CUSTOM_BASE_COLOR[scheme];
  const rgb = parseHexRgb(baseHex) ?? parseHexRgb(fallback) ?? [43, 76, 126];
  const [h, s, l] = rgbToHsl(rgb[0], rgb[1], rgb[2]);

  if (scheme === 'light') {
    const surfaceSat = s < 0.04 ? 0 : clamp(s * 0.72, 0.08, 0.72);
    const borderSat = s < 0.04 ? 0 : clamp(s * 0.62, 0.08, 0.64);
    const textSat = s < 0.04 ? 0 : clamp(s * 0.45, 0.08, 0.45);
    const lightnessOffset = (clamp(l, 0.35, 0.98) - 0.7) * 0.04;

    let topL = clamp(0.764 + lightnessOffset, 0.73, 0.805);
    while (
      topL < 0.88 &&
      (contrastRatio('#000000', hslToHex(h, surfaceSat * 1.04, topL)) ?? 0) < 7.5
    ) {
      topL += 0.01;
    }
    const baseL = clamp(topL + 0.198, 0.945, 0.988);
    const span = baseL - topL;

    const s0 = hslToHex(h, surfaceSat * 0.88, baseL);
    const s1 = hslToHex(h, surfaceSat * 0.95, baseL - span * 0.23);
    const s2 = hslToHex(h, surfaceSat, baseL - span * 0.47);
    const s3 = hslToHex(h, surfaceSat * 1.02, baseL - span * 0.74);
    const s4 = hslToHex(h, surfaceSat * 1.04, topL);

    const surfaces = [s0, s1, s2, s3, s4] as const;
    const border = hslToHex(h, borderSat, Math.max(0.58, topL - 0.1));
    const borderBright = ensureContrastHex(
      h,
      clamp(borderSat * 1.05, 0, 0.68),
      0.38,
      'darker',
      [s0, s1, s2],
      3.15,
    );

    const textMuted = ensureContrastHex(h, textSat, 0.25, 'darker', surfaces, 4.75);
    const mutedContrast = contrastRatio(textMuted, s4) ?? 4.75;
    const textSecondary = ensureContrastHex(
      h,
      textSat,
      0.19,
      'darker',
      surfaces,
      Math.max(5.6, mutedContrast + 0.5),
    );
    const secondaryContrast = contrastRatio(textSecondary, s4) ?? 5.6;
    const textPrimary = ensureContrastHex(
      h,
      textSat,
      0.11,
      'darker',
      surfaces,
      Math.max(7.2, secondaryContrast + 0.8),
    );

    return {
      '--color-surface-0': s0,
      '--color-surface-1': s1,
      '--color-surface-2': s2,
      '--color-surface-3': s3,
      '--color-surface-4': s4,
      '--color-border': border,
      '--color-border-bright': borderBright,
      '--color-text-primary': textPrimary,
      '--color-text-secondary': textSecondary,
      '--color-text-muted': textMuted,
      ...LIGHT_STATUS_TOKENS,
    };
  }

  const isTrueBlack = l < 0.03 && s < 0.08;
  const surfaceSat = isTrueBlack || s < 0.04 ? 0 : clamp(s * 0.68, 0.08, 0.68);
  const borderSat = isTrueBlack || s < 0.04 ? 0 : clamp(s * 0.6, 0.08, 0.62);
  const textSat = isTrueBlack || s < 0.04 ? 0 : clamp(s * 0.36, 0.06, 0.36);

  let baseL = isTrueBlack ? 0 : clamp(0.06 + clamp(l, 0, 0.6) * 0.055, 0.06, 0.095);
  let topL = baseL + 0.165;
  while (topL > 0.14 && (contrastRatio('#FFFFFF', hslToHex(h, surfaceSat, topL)) ?? 0) < 8.0) {
    topL -= 0.01;
    baseL = isTrueBlack ? 0 : Math.max(0.04, baseL - 0.004);
  }
  const span = topL - baseL;

  const s0 = isTrueBlack ? '#000000' : hslToHex(h, surfaceSat, baseL);
  const s1 = hslToHex(h, surfaceSat, baseL + span * 0.24);
  const s2 = hslToHex(h, surfaceSat, baseL + span * 0.48);
  const s3 = hslToHex(h, surfaceSat, baseL + span * 0.74);
  const s4 = hslToHex(h, surfaceSat, topL);

  const surfaces = [s0, s1, s2, s3, s4] as const;
  const border = hslToHex(h, borderSat, Math.min(0.45, topL + 0.025));
  const borderBright = hslToHex(h, clamp(borderSat * 1.05, 0, 0.66), Math.min(0.58, topL + 0.12));

  const textMuted = ensureContrastHex(h, textSat, 0.76, 'lighter', surfaces, 4.75);
  const mutedContrast = contrastRatio(textMuted, s4) ?? 4.75;
  const textSecondary = ensureContrastHex(
    h,
    textSat,
    0.84,
    'lighter',
    surfaces,
    Math.max(5.6, mutedContrast + 0.5),
  );
  const secondaryContrast = contrastRatio(textSecondary, s4) ?? 5.6;
  const textPrimary = ensureContrastHex(
    h,
    textSat * 0.7,
    0.94,
    'lighter',
    surfaces,
    Math.max(7.2, secondaryContrast + 0.8),
  );

  return {
    '--color-surface-0': s0,
    '--color-surface-1': s1,
    '--color-surface-2': s2,
    '--color-surface-3': s3,
    '--color-surface-4': s4,
    '--color-border': border,
    '--color-border-bright': borderBright,
    '--color-text-primary': textPrimary,
    '--color-text-secondary': textSecondary,
    '--color-text-muted': textMuted,
    ...DARK_STATUS_TOKENS,
  };
}

/** Resolve the active CSS variable palette for any preset, applying customBaseColor when custom. */
export function resolveThemePalette(
  preset: ConcreteThemePreset,
  customBaseColor?: string,
): ThemePalette {
  if (isCustomThemePreset(preset)) {
    const scheme = THEME_SCHEME[preset];
    return deriveCustomThemePalette(customBaseColor ?? DEFAULT_CUSTOM_BASE_COLOR[scheme], scheme);
  }
  return THEME_PRESETS[preset];
}

/**
 * Semantic application palettes. Text tokens are required to retain WCAG AA
 * contrast on the most elevated surface because the same tokens are used in
 * compact metadata, recovery copy, provider status, and disabled-adjacent UI.
 */
export const THEME_PRESETS: Record<ConcreteThemePreset, ThemePalette> = {
  kintsugi: {
    '--color-surface-0': '#0D0B0A',
    '--color-surface-1': '#141210',
    '--color-surface-2': '#1C1917',
    '--color-surface-3': '#262220',
    '--color-surface-4': '#302B28',
    '--color-border': 'rgba(213, 178, 97, 0.16)',
    '--color-border-bright': 'rgba(213, 178, 97, 0.36)',
    '--color-text-primary': '#F6EFE2',
    '--color-text-secondary': 'rgba(214, 206, 192, 0.74)',
    '--color-text-muted': 'rgba(214, 206, 192, 0.66)',
    '--color-success': '#22c55e',
    '--color-success-bg': 'rgba(34, 197, 94, 0.15)',
    '--color-error': '#ef4444',
    '--color-error-bg': 'rgba(239, 68, 68, 0.15)',
    '--color-warning': '#f59e0b',
    '--color-warning-bg': 'rgba(245, 158, 11, 0.15)',
    '--color-info': '#3b82f6',
    '--color-info-bg': 'rgba(59, 130, 246, 0.15)',
    '--color-added': '#22c55e',
    '--color-removed': '#ef4444',
    '--color-modified': '#f59e0b',
  },
  midnight: {
    '--color-surface-0': '#0a0a0b',
    '--color-surface-1': '#111113',
    '--color-surface-2': '#1a1a1e',
    '--color-surface-3': '#242428',
    '--color-surface-4': '#2e2e34',
    '--color-border': '#2a2a30',
    '--color-border-bright': '#3a3a42',
    '--color-text-primary': '#e8e8ed',
    '--color-text-secondary': '#b0b0ba',
    '--color-text-muted': '#9797a0',
    '--color-success': '#4ade80',
    '--color-success-bg': 'rgba(74, 222, 128, 0.15)',
    '--color-error': '#f87171',
    '--color-error-bg': 'rgba(248, 113, 113, 0.15)',
    '--color-warning': '#fbbf24',
    '--color-warning-bg': 'rgba(251, 191, 36, 0.15)',
    '--color-info': '#60a5fa',
    '--color-info-bg': 'rgba(96, 165, 250, 0.15)',
    '--color-added': '#4ade80',
    '--color-removed': '#f87171',
    '--color-modified': '#fbbf24',
  },
  nord: {
    '--color-surface-0': '#2e3440',
    '--color-surface-1': '#3b4252',
    '--color-surface-2': '#434c5e',
    '--color-surface-3': '#4c566a',
    '--color-surface-4': '#5a657d',
    '--color-border': '#4c566a',
    '--color-border-bright': '#5a657d',
    '--color-text-primary': '#eceff4',
    '--color-text-secondary': '#e5e9f0',
    '--color-text-muted': '#dee5ed',
    '--color-success': '#a3be8c',
    '--color-success-bg': 'rgba(163, 190, 140, 0.2)',
    '--color-error': '#bf616a',
    '--color-error-bg': 'rgba(191, 97, 106, 0.2)',
    '--color-warning': '#ebcb8b',
    '--color-warning-bg': 'rgba(235, 203, 139, 0.2)',
    '--color-info': '#81a1c1',
    '--color-info-bg': 'rgba(129, 161, 193, 0.2)',
    '--color-added': '#a3be8c',
    '--color-removed': '#bf616a',
    '--color-modified': '#ebcb8b',
  },
  dracula: {
    '--color-surface-0': '#1e1f29',
    '--color-surface-1': '#282a36',
    '--color-surface-2': '#2d303e',
    '--color-surface-3': '#343746',
    '--color-surface-4': '#3c3f52',
    '--color-border': '#44475a',
    '--color-border-bright': '#555870',
    '--color-text-primary': '#f8f8f2',
    '--color-text-secondary': '#c7c7d1',
    '--color-text-muted': '#a4adc6',
    '--color-success': '#50fa7b',
    '--color-success-bg': 'rgba(80, 250, 123, 0.15)',
    '--color-error': '#ff5555',
    '--color-error-bg': 'rgba(255, 85, 85, 0.15)',
    '--color-warning': '#f1fa8c',
    '--color-warning-bg': 'rgba(241, 250, 140, 0.15)',
    '--color-info': '#8be9fd',
    '--color-info-bg': 'rgba(139, 233, 253, 0.15)',
    '--color-added': '#50fa7b',
    '--color-removed': '#ff5555',
    '--color-modified': '#f1fa8c',
  },
  catppuccin: {
    '--color-surface-0': '#1e1e2e',
    '--color-surface-1': '#24243a',
    '--color-surface-2': '#2a2a42',
    '--color-surface-3': '#313148',
    '--color-surface-4': '#3a3a52',
    '--color-border': '#3a3a52',
    '--color-border-bright': '#4a4a65',
    '--color-text-primary': '#cdd6f4',
    '--color-text-secondary': '#a6adc8',
    '--color-text-muted': '#a0a7c1',
    '--color-success': '#a6e3a1',
    '--color-success-bg': 'rgba(166, 227, 161, 0.15)',
    '--color-error': '#f38ba8',
    '--color-error-bg': 'rgba(243, 139, 168, 0.15)',
    '--color-warning': '#f9e2af',
    '--color-warning-bg': 'rgba(249, 226, 175, 0.15)',
    '--color-info': '#89b4fa',
    '--color-info-bg': 'rgba(137, 180, 250, 0.15)',
    '--color-added': '#a6e3a1',
    '--color-removed': '#f38ba8',
    '--color-modified': '#f9e2af',
  },
  gruvbox: {
    '--color-surface-0': '#1d2021',
    '--color-surface-1': '#282828',
    '--color-surface-2': '#32302f',
    '--color-surface-3': '#3c3836',
    '--color-surface-4': '#504945',
    '--color-border': '#504945',
    '--color-border-bright': '#665c54',
    '--color-text-primary': '#ebdbb2',
    '--color-text-secondary': '#d5c4a1',
    '--color-text-muted': '#caba9b',
    '--color-success': '#b8bb26',
    '--color-success-bg': 'rgba(184, 187, 38, 0.2)',
    '--color-error': '#fb4934',
    '--color-error-bg': 'rgba(251, 73, 52, 0.2)',
    '--color-warning': '#fabd2f',
    '--color-warning-bg': 'rgba(250, 189, 47, 0.2)',
    '--color-info': '#83a598',
    '--color-info-bg': 'rgba(131, 165, 152, 0.2)',
    '--color-added': '#b8bb26',
    '--color-removed': '#fb4934',
    '--color-modified': '#fabd2f',
  },
  tokyo: {
    '--color-surface-0': '#1a1b26',
    '--color-surface-1': '#1f2335',
    '--color-surface-2': '#24283b',
    '--color-surface-3': '#2a2f45',
    '--color-surface-4': '#343b58',
    '--color-border': '#343b58',
    '--color-border-bright': '#414868',
    '--color-text-primary': '#c0caf5',
    '--color-text-secondary': '#a9b1d6',
    '--color-text-muted': '#9da7ce',
    '--color-success': '#9ece6a',
    '--color-success-bg': 'rgba(158, 206, 106, 0.15)',
    '--color-error': '#f7768e',
    '--color-error-bg': 'rgba(247, 118, 142, 0.15)',
    '--color-warning': '#e0af68',
    '--color-warning-bg': 'rgba(224, 175, 104, 0.15)',
    '--color-info': '#7aa2f7',
    '--color-info-bg': 'rgba(122, 162, 247, 0.15)',
    '--color-added': '#9ece6a',
    '--color-removed': '#f7768e',
    '--color-modified': '#e0af68',
  },
  solarized: {
    '--color-surface-0': '#002b36',
    '--color-surface-1': '#073642',
    '--color-surface-2': '#0b3f4a',
    '--color-surface-3': '#124853',
    '--color-surface-4': '#1a5563',
    '--color-border': '#1a5563',
    '--color-border-bright': '#2b6776',
    '--color-text-primary': '#d6e2e2',
    '--color-text-secondary': '#c1cfcf',
    '--color-text-muted': '#b4c2c3',
    '--color-success': '#b6cc32',
    '--color-success-bg': 'rgba(182, 204, 50, 0.16)',
    '--color-error': '#ff7b72',
    '--color-error-bg': 'rgba(255, 123, 114, 0.16)',
    '--color-warning': '#f0c94b',
    '--color-warning-bg': 'rgba(240, 201, 75, 0.16)',
    '--color-info': '#6bb8e8',
    '--color-info-bg': 'rgba(107, 184, 232, 0.16)',
    '--color-added': '#b6cc32',
    '--color-removed': '#ff7b72',
    '--color-modified': '#f0c94b',
  },
  obsidian: {
    '--color-surface-0': '#000000',
    '--color-surface-1': '#08080A',
    '--color-surface-2': '#101014',
    '--color-surface-3': '#18181E',
    '--color-surface-4': '#22222A',
    '--color-border': '#262630',
    '--color-border-bright': '#3C3C4A',
    '--color-text-primary': '#F7F7F9',
    '--color-text-secondary': '#C6C6D0',
    '--color-text-muted': '#A1A1B0',
    '--color-success': '#4ade80',
    '--color-success-bg': 'rgba(74, 222, 128, 0.15)',
    '--color-error': '#f87171',
    '--color-error-bg': 'rgba(248, 113, 113, 0.15)',
    '--color-warning': '#fbbf24',
    '--color-warning-bg': 'rgba(251, 191, 36, 0.15)',
    '--color-info': '#60a5fa',
    '--color-info-bg': 'rgba(96, 165, 250, 0.15)',
    '--color-added': '#4ade80',
    '--color-removed': '#f87171',
    '--color-modified': '#fbbf24',
  },
  espresso: {
    '--color-surface-0': '#18120D',
    '--color-surface-1': '#241B14',
    '--color-surface-2': '#30251C',
    '--color-surface-3': '#3D2F24',
    '--color-surface-4': '#4B3A2C',
    '--color-border': '#4B3A2C',
    '--color-border-bright': '#66503E',
    '--color-text-primary': '#F3E7D8',
    '--color-text-secondary': '#D8C5B0',
    '--color-text-muted': '#C6B19A',
    '--color-success': '#86efac',
    '--color-success-bg': 'rgba(134, 239, 172, 0.16)',
    '--color-error': '#fca5a5',
    '--color-error-bg': 'rgba(252, 165, 165, 0.16)',
    '--color-warning': '#fcd34d',
    '--color-warning-bg': 'rgba(252, 211, 77, 0.16)',
    '--color-info': '#93c5fd',
    '--color-info-bg': 'rgba(147, 197, 253, 0.16)',
    '--color-added': '#86efac',
    '--color-removed': '#fca5a5',
    '--color-modified': '#fcd34d',
  },
  everforest: {
    '--color-surface-0': '#1A221D',
    '--color-surface-1': '#232E27',
    '--color-surface-2': '#2C3931',
    '--color-surface-3': '#36463C',
    '--color-surface-4': '#425449',
    '--color-border': '#425449',
    '--color-border-bright': '#586E60',
    '--color-text-primary': '#EAE4D2',
    '--color-text-secondary': '#D4D3C0',
    '--color-text-muted': '#C8CBB9',
    '--color-success': '#a7c080',
    '--color-success-bg': 'rgba(167, 192, 128, 0.18)',
    '--color-error': '#e67e80',
    '--color-error-bg': 'rgba(230, 126, 128, 0.18)',
    '--color-warning': '#dbbc7f',
    '--color-warning-bg': 'rgba(219, 188, 127, 0.18)',
    '--color-info': '#7fbbb3',
    '--color-info-bg': 'rgba(127, 187, 179, 0.18)',
    '--color-added': '#a7c080',
    '--color-removed': '#e67e80',
    '--color-modified': '#dbbc7f',
  },
  'rose-pine': {
    '--color-surface-0': '#1D141D',
    '--color-surface-1': '#2A1D2A',
    '--color-surface-2': '#352536',
    '--color-surface-3': '#422F43',
    '--color-surface-4': '#503A52',
    '--color-border': '#503A52',
    '--color-border-bright': '#6A4F6D',
    '--color-text-primary': '#F5E9F3',
    '--color-text-secondary': '#DFCBE0',
    '--color-text-muted': '#D0B9D1',
    '--color-success': '#9ccfd8',
    '--color-success-bg': 'rgba(156, 207, 216, 0.18)',
    '--color-error': '#eb6f92',
    '--color-error-bg': 'rgba(235, 111, 146, 0.18)',
    '--color-warning': '#f6c177',
    '--color-warning-bg': 'rgba(246, 193, 119, 0.18)',
    '--color-info': '#c4a7e7',
    '--color-info-bg': 'rgba(196, 167, 231, 0.18)',
    '--color-added': '#9ccfd8',
    '--color-removed': '#eb6f92',
    '--color-modified': '#f6c177',
  },
  bordeaux: {
    '--color-surface-0': '#1D0D12',
    '--color-surface-1': '#2C141C',
    '--color-surface-2': '#391B25',
    '--color-surface-3': '#47232F',
    '--color-surface-4': '#562B3A',
    '--color-border': '#562B3A',
    '--color-border-bright': '#733B4E',
    '--color-text-primary': '#F7E8EC',
    '--color-text-secondary': '#E2C6CE',
    '--color-text-muted': '#D2B2BC',
    '--color-success': '#6ee7b7',
    '--color-success-bg': 'rgba(110, 231, 183, 0.16)',
    '--color-error': '#fda4af',
    '--color-error-bg': 'rgba(253, 164, 175, 0.18)',
    '--color-warning': '#fcd34d',
    '--color-warning-bg': 'rgba(252, 211, 77, 0.16)',
    '--color-info': '#93c5fd',
    '--color-info-bg': 'rgba(147, 197, 253, 0.16)',
    '--color-added': '#6ee7b7',
    '--color-removed': '#fda4af',
    '--color-modified': '#fcd34d',
  },
  cobalt: {
    '--color-surface-0': '#08192E',
    '--color-surface-1': '#0F2747',
    '--color-surface-2': '#16335A',
    '--color-surface-3': '#1E4170',
    '--color-surface-4': '#274F85',
    '--color-border': '#274F85',
    '--color-border-bright': '#3869AD',
    '--color-text-primary': '#E8F1FC',
    '--color-text-secondary': '#CADCF5',
    '--color-text-muted': '#BCCFEA',
    '--color-success': '#6ee7b7',
    '--color-success-bg': 'rgba(110, 231, 183, 0.16)',
    '--color-error': '#fca5a5',
    '--color-error-bg': 'rgba(252, 165, 165, 0.16)',
    '--color-warning': '#fde047',
    '--color-warning-bg': 'rgba(253, 224, 71, 0.16)',
    '--color-info': '#7dd3fc',
    '--color-info-bg': 'rgba(125, 211, 252, 0.16)',
    '--color-added': '#6ee7b7',
    '--color-removed': '#fca5a5',
    '--color-modified': '#fde047',
  },
  amethyst: {
    '--color-surface-0': '#191029',
    '--color-surface-1': '#26193E',
    '--color-surface-2': '#312150',
    '--color-surface-3': '#3E2B63',
    '--color-surface-4': '#4B3578',
    '--color-border': '#4B3578',
    '--color-border-bright': '#64499C',
    '--color-text-primary': '#F1EAFC',
    '--color-text-secondary': '#D8CAF2',
    '--color-text-muted': '#C8B6EA',
    '--color-success': '#86efac',
    '--color-success-bg': 'rgba(134, 239, 172, 0.16)',
    '--color-error': '#fda4af',
    '--color-error-bg': 'rgba(253, 164, 175, 0.16)',
    '--color-warning': '#fde047',
    '--color-warning-bg': 'rgba(253, 224, 71, 0.16)',
    '--color-info': '#93c5fd',
    '--color-info-bg': 'rgba(147, 197, 253, 0.16)',
    '--color-added': '#86efac',
    '--color-removed': '#fda4af',
    '--color-modified': '#fde047',
  },
  'custom-dark': deriveCustomThemePalette(DEFAULT_CUSTOM_BASE_COLOR.dark, 'dark'),
  light: {
    '--color-surface-0': '#ffffff',
    '--color-surface-1': '#f8f9fa',
    '--color-surface-2': '#f1f3f5',
    '--color-surface-3': '#e9ecef',
    '--color-surface-4': '#dee2e6',
    '--color-border': '#bec5cd',
    '--color-border-bright': '#7c8794',
    '--color-text-primary': '#212529',
    '--color-text-secondary': '#495057',
    '--color-text-muted': '#5d6369',
    '--color-success': '#15803d',
    '--color-success-bg': 'rgba(21, 128, 61, 0.12)',
    '--color-error': '#b91c1c',
    '--color-error-bg': 'rgba(185, 28, 28, 0.12)',
    '--color-warning': '#b45309',
    '--color-warning-bg': 'rgba(180, 83, 9, 0.12)',
    '--color-info': '#1d4ed8',
    '--color-info-bg': 'rgba(29, 78, 216, 0.12)',
    '--color-added': '#15803d',
    '--color-removed': '#b91c1c',
    '--color-modified': '#b45309',
  },
  'kintsugi-light': {
    '--color-surface-0': '#FFF9E8',
    '--color-surface-1': '#FCF0CF',
    '--color-surface-2': '#F7E6B8',
    '--color-surface-3': '#F0D99E',
    '--color-surface-4': '#E8CB85',
    '--color-border': 'rgba(176, 132, 32, 0.30)',
    '--color-border-bright': '#8C6A1C',
    '--color-text-primary': '#2A1F0A',
    '--color-text-secondary': '#4A3812',
    '--color-text-muted': '#57441A',
    '--color-success': '#15803d',
    '--color-success-bg': 'rgba(21, 128, 61, 0.12)',
    '--color-error': '#b91c1c',
    '--color-error-bg': 'rgba(185, 28, 28, 0.12)',
    '--color-warning': '#b45309',
    '--color-warning-bg': 'rgba(180, 83, 9, 0.12)',
    '--color-info': '#1d4ed8',
    '--color-info-bg': 'rgba(29, 78, 216, 0.12)',
    '--color-added': '#15803d',
    '--color-removed': '#b91c1c',
    '--color-modified': '#b45309',
  },
  'nord-light': {
    '--color-surface-0': '#F2F6FB',
    '--color-surface-1': '#E3EBF6',
    '--color-surface-2': '#D4E0F1',
    '--color-surface-3': '#C4D4EA',
    '--color-surface-4': '#B3C6E2',
    '--color-border': '#A7BAD8',
    '--color-border-bright': '#5E7598',
    '--color-text-primary': '#1B2638',
    '--color-text-secondary': '#2B3B55',
    '--color-text-muted': '#35486A',
    '--color-success': '#15803d',
    '--color-success-bg': 'rgba(21, 128, 61, 0.12)',
    '--color-error': '#b91c1c',
    '--color-error-bg': 'rgba(185, 28, 28, 0.12)',
    '--color-warning': '#b45309',
    '--color-warning-bg': 'rgba(180, 83, 9, 0.12)',
    '--color-info': '#1d4ed8',
    '--color-info-bg': 'rgba(29, 78, 216, 0.12)',
    '--color-added': '#15803d',
    '--color-removed': '#b91c1c',
    '--color-modified': '#b45309',
  },
  'tokyo-day': {
    '--color-surface-0': '#EEF0FC',
    '--color-surface-1': '#DFE3FA',
    '--color-surface-2': '#D0D6F6',
    '--color-surface-3': '#C0C8F1',
    '--color-surface-4': '#B0BAEC',
    '--color-border': '#A0AAE0',
    '--color-border-bright': '#5560A8',
    '--color-text-primary': '#161E4A',
    '--color-text-secondary': '#26316B',
    '--color-text-muted': '#2F3B78',
    '--color-success': '#15803d',
    '--color-success-bg': 'rgba(21, 128, 61, 0.12)',
    '--color-error': '#b91c1c',
    '--color-error-bg': 'rgba(185, 28, 28, 0.12)',
    '--color-warning': '#b45309',
    '--color-warning-bg': 'rgba(180, 83, 9, 0.12)',
    '--color-info': '#1d4ed8',
    '--color-info-bg': 'rgba(29, 78, 216, 0.12)',
    '--color-added': '#15803d',
    '--color-removed': '#b91c1c',
    '--color-modified': '#b45309',
  },
  lagoon: {
    '--color-surface-0': '#F0FAF9',
    '--color-surface-1': '#DDF2F0',
    '--color-surface-2': '#CAEAE6',
    '--color-surface-3': '#B6E0DC',
    '--color-surface-4': '#A2D6D1',
    '--color-border': '#8EC6C0',
    '--color-border-bright': '#2F7A73',
    '--color-text-primary': '#0F2A28',
    '--color-text-secondary': '#1C403D',
    '--color-text-muted': '#234B47',
    '--color-success': '#15803d',
    '--color-success-bg': 'rgba(21, 128, 61, 0.12)',
    '--color-error': '#b91c1c',
    '--color-error-bg': 'rgba(185, 28, 28, 0.12)',
    '--color-warning': '#b45309',
    '--color-warning-bg': 'rgba(180, 83, 9, 0.12)',
    '--color-info': '#1d4ed8',
    '--color-info-bg': 'rgba(29, 78, 216, 0.12)',
    '--color-added': '#15803d',
    '--color-removed': '#b91c1c',
    '--color-modified': '#b45309',
  },
  'everforest-light': {
    '--color-surface-0': '#F6F8EC',
    '--color-surface-1': '#E9EFD8',
    '--color-surface-2': '#DCE6C6',
    '--color-surface-3': '#CEDBB3',
    '--color-surface-4': '#C0D0A0',
    '--color-border': '#AFC08E',
    '--color-border-bright': '#5F7A3A',
    '--color-text-primary': '#1F2A14',
    '--color-text-secondary': '#33431F',
    '--color-text-muted': '#3B4D25',
    '--color-success': '#15803d',
    '--color-success-bg': 'rgba(21, 128, 61, 0.12)',
    '--color-error': '#b91c1c',
    '--color-error-bg': 'rgba(185, 28, 28, 0.12)',
    '--color-warning': '#b45309',
    '--color-warning-bg': 'rgba(180, 83, 9, 0.12)',
    '--color-info': '#1d4ed8',
    '--color-info-bg': 'rgba(29, 78, 216, 0.12)',
    '--color-added': '#15803d',
    '--color-removed': '#b91c1c',
    '--color-modified': '#b45309',
  },
  'gruvbox-light': {
    '--color-surface-0': '#FBF1C7',
    '--color-surface-1': '#F0E2B0',
    '--color-surface-2': '#E5D49C',
    '--color-surface-3': '#D9C588',
    '--color-surface-4': '#CDB674',
    '--color-border': '#BBA463',
    '--color-border-bright': '#7C6A2E',
    '--color-text-primary': '#1D2021',
    '--color-text-secondary': '#3C3836',
    '--color-text-muted': '#45403A',
    '--color-success': '#15803d',
    '--color-success-bg': 'rgba(21, 128, 61, 0.12)',
    '--color-error': '#b91c1c',
    '--color-error-bg': 'rgba(185, 28, 28, 0.12)',
    '--color-warning': '#b45309',
    '--color-warning-bg': 'rgba(180, 83, 9, 0.12)',
    '--color-info': '#1d4ed8',
    '--color-info-bg': 'rgba(29, 78, 216, 0.12)',
    '--color-added': '#15803d',
    '--color-removed': '#b91c1c',
    '--color-modified': '#b45309',
  },
  'rose-pine-dawn': {
    '--color-surface-0': '#FFF4F1',
    '--color-surface-1': '#FCE6E1',
    '--color-surface-2': '#F8D8D1',
    '--color-surface-3': '#F2C8C0',
    '--color-surface-4': '#EBB8AF',
    '--color-border': '#DDA59C',
    '--color-border-bright': '#A0544C',
    '--color-text-primary': '#3A1E2A',
    '--color-text-secondary': '#5A3343',
    '--color-text-muted': '#663B4C',
    '--color-success': '#15803d',
    '--color-success-bg': 'rgba(21, 128, 61, 0.12)',
    '--color-error': '#b91c1c',
    '--color-error-bg': 'rgba(185, 28, 28, 0.12)',
    '--color-warning': '#b45309',
    '--color-warning-bg': 'rgba(180, 83, 9, 0.12)',
    '--color-info': '#1d4ed8',
    '--color-info-bg': 'rgba(29, 78, 216, 0.12)',
    '--color-added': '#15803d',
    '--color-removed': '#b91c1c',
    '--color-modified': '#b45309',
  },
  'catppuccin-latte': {
    '--color-surface-0': '#F7F2FF',
    '--color-surface-1': '#EEE4FD',
    '--color-surface-2': '#E4D7FA',
    '--color-surface-3': '#D9C9F5',
    '--color-surface-4': '#CDBAEF',
    '--color-border': '#BCA6E3',
    '--color-border-bright': '#7556A8',
    '--color-text-primary': '#2A1F42',
    '--color-text-secondary': '#42345F',
    '--color-text-muted': '#4C3D6C',
    '--color-success': '#15803d',
    '--color-success-bg': 'rgba(21, 128, 61, 0.12)',
    '--color-error': '#b91c1c',
    '--color-error-bg': 'rgba(185, 28, 28, 0.12)',
    '--color-warning': '#b45309',
    '--color-warning-bg': 'rgba(180, 83, 9, 0.12)',
    '--color-info': '#1d4ed8',
    '--color-info-bg': 'rgba(29, 78, 216, 0.12)',
    '--color-added': '#15803d',
    '--color-removed': '#b91c1c',
    '--color-modified': '#b45309',
  },
  coffee: {
    '--color-surface-0': '#F3EAE1',
    '--color-surface-1': '#E7D8C9',
    '--color-surface-2': '#DBC7B3',
    '--color-surface-3': '#CEB59D',
    '--color-surface-4': '#C1A489',
    '--color-border': '#B09174',
    '--color-border-bright': '#6E4B2E',
    '--color-text-primary': '#24140A',
    '--color-text-secondary': '#3B2314',
    '--color-text-muted': '#442A19',
    ...LIGHT_STATUS_TOKENS,
  },
  apricot: {
    '--color-surface-0': '#FFF4EC',
    '--color-surface-1': '#FDE2CE',
    '--color-surface-2': '#F9D2B5',
    '--color-surface-3': '#F2BE98',
    '--color-surface-4': '#E8AA7D',
    '--color-border': '#D89668',
    '--color-border-bright': '#8C4B1F',
    '--color-text-primary': '#341A0B',
    '--color-text-secondary': '#4E2B15',
    '--color-text-muted': '#563119',
    ...LIGHT_STATUS_TOKENS,
  },
  mint: {
    '--color-surface-0': '#EEF9F2',
    '--color-surface-1': '#D9F1E2',
    '--color-surface-2': '#C4E7D2',
    '--color-surface-3': '#AEDBC0',
    '--color-surface-4': '#98CEAE',
    '--color-border': '#80BC99',
    '--color-border-bright': '#266B45',
    '--color-text-primary': '#0E2B1B',
    '--color-text-secondary': '#1B422C',
    '--color-text-muted': '#224E36',
    ...LIGHT_STATUS_TOKENS,
  },
  sakura: {
    '--color-surface-0': '#FEF1F8',
    '--color-surface-1': '#F9DCEE',
    '--color-surface-2': '#F2C6E2',
    '--color-surface-3': '#E9AED4',
    '--color-surface-4': '#DF97C5',
    '--color-border': '#CE82B3',
    '--color-border-bright': '#8A306B',
    '--color-text-primary': '#361128',
    '--color-text-secondary': '#511E3E',
    '--color-text-muted': '#5B2547',
    ...LIGHT_STATUS_TOKENS,
  },
  cerulean: {
    '--color-surface-0': '#EBF6FD',
    '--color-surface-1': '#CBEAF9',
    '--color-surface-2': '#B1DFF6',
    '--color-surface-3': '#93D2F2',
    '--color-surface-4': '#77C4EC',
    '--color-border': '#62AED8',
    '--color-border-bright': '#1B658E',
    '--color-text-primary': '#0C2638',
    '--color-text-secondary': '#183C54',
    '--color-text-muted': '#214A66',
    ...LIGHT_STATUS_TOKENS,
  },
  'slate-mist': {
    '--color-surface-0': '#EAECEF',
    '--color-surface-1': '#DCE0E6',
    '--color-surface-2': '#CED3DB',
    '--color-surface-3': '#C0C6D0',
    '--color-surface-4': '#B1B8C4',
    '--color-border': '#9AA2B0',
    '--color-border-bright': '#4D5666',
    '--color-text-primary': '#161A20',
    '--color-text-secondary': '#2B313B',
    '--color-text-muted': '#353C48',
    ...LIGHT_STATUS_TOKENS,
  },
  'custom-light': deriveCustomThemePalette(DEFAULT_CUSTOM_BASE_COLOR.light, 'light'),
};

/** Which system color-scheme each preset renders. */
export const THEME_SCHEME: Record<ConcreteThemePreset, ThemeScheme> = {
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
};

/** Ordered, labelled presets for pickers — 16 dark options first, then 16 light. */
export const THEME_PRESET_OPTIONS: Array<{
  id: ConcreteThemePreset;
  label: string;
  scheme: ThemeScheme;
}> = [
  { id: 'kintsugi', label: 'Kintsugi', scheme: 'dark' },
  { id: 'midnight', label: 'Midnight', scheme: 'dark' },
  { id: 'nord', label: 'Nord', scheme: 'dark' },
  { id: 'dracula', label: 'Dracula', scheme: 'dark' },
  { id: 'catppuccin', label: 'Catppuccin', scheme: 'dark' },
  { id: 'gruvbox', label: 'Gruvbox', scheme: 'dark' },
  { id: 'tokyo', label: 'Tokyo Night', scheme: 'dark' },
  { id: 'solarized', label: 'Solarized Dark', scheme: 'dark' },
  { id: 'obsidian', label: 'Obsidian', scheme: 'dark' },
  { id: 'espresso', label: 'Espresso', scheme: 'dark' },
  { id: 'everforest', label: 'Everforest Dark', scheme: 'dark' },
  { id: 'rose-pine', label: 'Rosé Pine', scheme: 'dark' },
  { id: 'bordeaux', label: 'Bordeaux', scheme: 'dark' },
  { id: 'cobalt', label: 'Cobalt', scheme: 'dark' },
  { id: 'amethyst', label: 'Amethyst', scheme: 'dark' },
  { id: 'custom-dark', label: 'Custom', scheme: 'dark' },
  { id: 'kintsugi-light', label: 'Kintsugi Ivory', scheme: 'light' },
  { id: 'light', label: 'Light', scheme: 'light' },
  { id: 'nord-light', label: 'Nord Snow', scheme: 'light' },
  { id: 'tokyo-day', label: 'Tokyo Day', scheme: 'light' },
  { id: 'lagoon', label: 'Lagoon', scheme: 'light' },
  { id: 'everforest-light', label: 'Everforest Light', scheme: 'light' },
  { id: 'gruvbox-light', label: 'Gruvbox Light', scheme: 'light' },
  { id: 'rose-pine-dawn', label: 'Rosé Pine Dawn', scheme: 'light' },
  { id: 'catppuccin-latte', label: 'Catppuccin Latte', scheme: 'light' },
  { id: 'coffee', label: 'Coffee', scheme: 'light' },
  { id: 'apricot', label: 'Apricot', scheme: 'light' },
  { id: 'mint', label: 'Mint', scheme: 'light' },
  { id: 'sakura', label: 'Sakura', scheme: 'light' },
  { id: 'cerulean', label: 'Cerulean', scheme: 'light' },
  { id: 'slate-mist', label: 'Slate Mist', scheme: 'light' },
  { id: 'custom-light', label: 'Custom', scheme: 'light' },
];
