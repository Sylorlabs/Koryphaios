// xterm.js theme derived from the live Koryphaios theme tokens. The terminal
// renders to a canvas, so CSS variables cannot reach it directly: the tokens are
// resolved to concrete colors and recomputed whenever the theme changes.

import type { ITheme } from '@xterm/xterm';

/** Resolves a CSS color expression (a token, or color-mix over tokens) to a concrete color. */
export type CssColorResolver = (expression: string) => string;

const ANSI_TOKENS = {
  red: 'var(--color-error)',
  green: 'var(--color-success)',
  yellow: 'var(--color-warning)',
  blue: 'var(--color-info)',
  magenta: 'var(--color-accent-secondary)',
  cyan: 'color-mix(in srgb, var(--color-info) 55%, var(--color-success))',
} as const;

function mix(color: string, other: string, percent: number): string {
  return `color-mix(in srgb, ${color} ${percent}%, ${other})`;
}

export function buildTerminalTheme(resolve: CssColorResolver, isDark: boolean): ITheme {
  const surface = 'var(--color-surface-0)';
  const text = 'var(--color-text-primary)';
  // Bright variants lean towards the text color: lighter on dark themes, deeper on light ones.
  const brighten = (token: string) => mix(token, text, 72);
  return {
    background: resolve(surface),
    foreground: resolve(text),
    cursor: resolve('var(--color-accent)'),
    cursorAccent: resolve(surface),
    selectionBackground: resolve(mix('var(--color-accent)', 'transparent', 32)),
    selectionInactiveBackground: resolve(mix('var(--color-text-muted)', 'transparent', 22)),
    black: resolve(isDark ? 'var(--color-surface-3)' : 'var(--color-text-primary)'),
    red: resolve(ANSI_TOKENS.red),
    green: resolve(ANSI_TOKENS.green),
    yellow: resolve(ANSI_TOKENS.yellow),
    blue: resolve(ANSI_TOKENS.blue),
    magenta: resolve(ANSI_TOKENS.magenta),
    cyan: resolve(ANSI_TOKENS.cyan),
    white: resolve(isDark ? 'var(--color-text-secondary)' : 'var(--color-surface-3)'),
    brightBlack: resolve('var(--color-text-muted)'),
    brightRed: resolve(brighten(ANSI_TOKENS.red)),
    brightGreen: resolve(brighten(ANSI_TOKENS.green)),
    brightYellow: resolve(brighten(ANSI_TOKENS.yellow)),
    brightBlue: resolve(brighten(ANSI_TOKENS.blue)),
    brightMagenta: resolve(brighten(ANSI_TOKENS.magenta)),
    brightCyan: resolve(brighten(ANSI_TOKENS.cyan)),
    brightWhite: resolve(isDark ? 'var(--color-text-primary)' : 'var(--color-surface-4)'),
  };
}

/** Convert modern CSS color strings (like WebKit's `color(srgb ...)`) into standard rgb/rgba
 *  so xterm.js's canvas renderer can parse every resolved theme token without throwing. */
function normalizeCssColorForXterm(
  value: string,
  canvasCtx: CanvasRenderingContext2D | null,
): string {
  const trimmed = value.trim();
  if (!trimmed) return trimmed;
  if (/^(#[0-9a-f]{3,8}|rgba?\(|hsla?\()/i.test(trimmed)) return trimmed;
  if (!canvasCtx) return trimmed;
  try {
    canvasCtx.clearRect(0, 0, 1, 1);
    canvasCtx.fillStyle = '#000000';
    canvasCtx.fillStyle = trimmed;
    canvasCtx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = canvasCtx.getImageData(0, 0, 1, 1).data;
    if (a === 255) return `rgb(${r}, ${g}, ${b})`;
    return `rgba(${r}, ${g}, ${b}, ${Number((a / 255).toFixed(3))})`;
  } catch {
    return trimmed;
  }
}

/** A resolver that asks the browser to compute each expression against `host`. */
export function createDomColorResolver(host: HTMLElement): {
  resolve: CssColorResolver;
  dispose: () => void;
} {
  const probe = document.createElement('span');
  probe.style.position = 'absolute';
  probe.style.visibility = 'hidden';
  probe.style.pointerEvents = 'none';
  probe.setAttribute('aria-hidden', 'true');
  host.appendChild(probe);
  let canvasCtx: CanvasRenderingContext2D | null = null;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    canvasCtx = canvas.getContext('2d', { willReadFrequently: true });
  } catch {
    canvasCtx = null;
  }
  return {
    resolve: (expression) => {
      probe.style.color = '';
      probe.style.color = expression;
      const value = getComputedStyle(probe).color;
      return normalizeCssColorForXterm(value || expression, canvasCtx);
    },
    dispose: () => probe.remove(),
  };
}

export function resolveTerminalFontFamily(host: HTMLElement): string {
  const value = getComputedStyle(host).getPropertyValue('--font-mono').trim();
  return value || 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
}
