import { describe, expect, it } from 'vitest';
import {
  THEME_PRESETS,
  THEME_PRESET_OPTIONS,
  deriveCustomThemePalette,
  isCustomThemePreset,
} from './theme-palette';

type Rgb = [number, number, number];

function parseHex(value: string): Rgb {
  const match = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(value.trim());
  if (!match) throw new Error(`Expected #RRGGBB, received ${value}`);
  return [parseInt(match[1], 16), parseInt(match[2], 16), parseInt(match[3], 16)];
}

function parseColor(value: string, background: Rgb): Rgb {
  if (value.startsWith('#')) return parseHex(value);
  const match = /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([\d.]+)\s*\)$/i.exec(value.trim());
  if (!match) throw new Error(`Unsupported theme color: ${value}`);
  const foreground: Rgb = [Number(match[1]), Number(match[2]), Number(match[3])];
  const alpha = Number(match[4]);
  return foreground.map((channel, index) =>
    Math.round(channel * alpha + background[index] * (1 - alpha)),
  ) as Rgb;
}

function linearChannel(channel: number): number {
  const normalized = channel / 255;
  return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
}

function luminance([red, green, blue]: Rgb): number {
  return 0.2126 * linearChannel(red) + 0.7152 * linearChannel(green) + 0.0722 * linearChannel(blue);
}

function contrastRatio(foreground: Rgb, background: Rgb): number {
  const light = Math.max(luminance(foreground), luminance(background));
  const dark = Math.min(luminance(foreground), luminance(background));
  return (light + 0.05) / (dark + 0.05);
}

describe('theme palette accessibility contracts', () => {
  it('keeps light-mode checkbox outlines visible on content surfaces', () => {
    for (const option of THEME_PRESET_OPTIONS.filter((entry) => entry.scheme === 'light')) {
      const palette = THEME_PRESETS[option.id];
      for (const token of ['--color-surface-0', '--color-surface-1', '--color-surface-2']) {
        const background = parseHex(palette[token]);
        expect(
          contrastRatio(parseColor(palette['--color-border-bright'], background), background),
          `${option.id} border-bright on ${token}`,
        ).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it('keeps primary, secondary, and muted text AA-readable on every surface', () => {
    for (const [themeName, palette] of Object.entries(THEME_PRESETS)) {
      const surfaces = Object.entries(palette).filter(([token]) =>
        /^--color-surface-[0-4]$/.test(token),
      );
      const textTokens = [
        '--color-text-primary',
        '--color-text-secondary',
        '--color-text-muted',
      ] as const;

      expect(surfaces).toHaveLength(5);
      for (const [surfaceToken, surfaceValue] of surfaces) {
        const background = parseHex(surfaceValue);
        for (const textToken of textTokens) {
          const textValue = palette[textToken];
          expect(textValue).toBeTruthy();
          const ratio = contrastRatio(parseColor(textValue, background), background);
          expect(
            ratio,
            `${themeName} ${textToken} on ${surfaceToken} has contrast ${ratio.toFixed(2)}:1`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it('preserves a visible hierarchy on the most elevated surface', () => {
    for (const [themeName, palette] of Object.entries(THEME_PRESETS)) {
      const background = parseHex(palette['--color-surface-4']);
      const primary = contrastRatio(
        parseColor(palette['--color-text-primary'], background),
        background,
      );
      const secondary = contrastRatio(
        parseColor(palette['--color-text-secondary'], background),
        background,
      );
      const muted = contrastRatio(
        parseColor(palette['--color-text-muted'], background),
        background,
      );

      expect(primary, `${themeName} primary hierarchy`).toBeGreaterThanOrEqual(secondary);
      expect(secondary, `${themeName} secondary hierarchy`).toBeGreaterThanOrEqual(muted);
    }
  });

  it('exposes exactly 16 light and 16 dark options with Custom in slot 16', () => {
    const lightOptions = THEME_PRESET_OPTIONS.filter((entry) => entry.scheme === 'light');
    const darkOptions = THEME_PRESET_OPTIONS.filter((entry) => entry.scheme === 'dark');

    expect(lightOptions).toHaveLength(16);
    expect(darkOptions).toHaveLength(16);
    expect(lightOptions[15]?.id).toBe('custom-light');
    expect(darkOptions[15]?.id).toBe('custom-dark');
    expect(isCustomThemePreset(lightOptions[15]!.id)).toBe(true);
    expect(isCustomThemePreset(darkOptions[15]!.id)).toBe(true);

    // Every built-in preset has a distinct primary surface color.
    const builtInSurfaces = THEME_PRESET_OPTIONS.filter(
      (entry) => !isCustomThemePreset(entry.id),
    ).map((entry) => THEME_PRESETS[entry.id]['--color-surface-1'].toLowerCase());
    expect(new Set(builtInSurfaces).size).toBe(builtInSurfaces.length);
  });

  it('derives WCAG AA palettes for any picked custom color in both schemes', () => {
    const sampleHexes = [
      '#000000',
      '#FFFFFF',
      '#808080',
      '#FF0000',
      '#FF7F00',
      '#FFFF00',
      '#00FF00',
      '#00FFFF',
      '#0000FF',
      '#8B5CF6',
      '#FF00FF',
      '#6F4E37',
      '#1A4D3E',
      '#E8B4A0',
      '#123456',
      'invalid-fallback',
    ];

    for (const scheme of ['light', 'dark'] as const) {
      for (const hex of sampleHexes) {
        const palette = deriveCustomThemePalette(hex, scheme);
        const surfaces = [
          '--color-surface-0',
          '--color-surface-1',
          '--color-surface-2',
          '--color-surface-3',
          '--color-surface-4',
        ] as const;

        for (const token of surfaces) {
          const bg = parseHex(palette[token]);
          for (const textToken of [
            '--color-text-primary',
            '--color-text-secondary',
            '--color-text-muted',
          ] as const) {
            const ratio = contrastRatio(parseColor(palette[textToken], bg), bg);
            expect(
              ratio,
              `${scheme} custom(${hex}) ${textToken} on ${token} = ${ratio.toFixed(2)}:1`,
            ).toBeGreaterThanOrEqual(4.5);
          }
        }

        const topBg = parseHex(palette['--color-surface-4']);
        const primary = contrastRatio(parseColor(palette['--color-text-primary'], topBg), topBg);
        const secondary = contrastRatio(
          parseColor(palette['--color-text-secondary'], topBg),
          topBg,
        );
        const muted = contrastRatio(parseColor(palette['--color-text-muted'], topBg), topBg);
        expect(primary).toBeGreaterThanOrEqual(secondary);
        expect(secondary).toBeGreaterThanOrEqual(muted);

        if (scheme === 'light') {
          for (const token of [
            '--color-surface-0',
            '--color-surface-1',
            '--color-surface-2',
          ] as const) {
            const bg = parseHex(palette[token]);
            expect(
              contrastRatio(parseColor(palette['--color-border-bright'], bg), bg),
              `light custom(${hex}) border-bright on ${token}`,
            ).toBeGreaterThanOrEqual(3);
          }
        }
      }
    }

    expect(deriveCustomThemePalette('#000000', 'dark')['--color-surface-0']).toBe('#000000');
  });
});
