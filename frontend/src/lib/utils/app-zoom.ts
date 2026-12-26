/**
 * App zoom — scale the whole interface through the design tokens and the root
 * font size (rem), so Koryphaios themes, accents and layout move together
 * instead of the browser's crude page zoom. Pure helpers live here; the theme
 * store owns the persisted value.
 */

export const ZOOM_DEFAULT = 1;
export const ZOOM_MIN = 0.67;
export const ZOOM_MAX = 2.5;

/** Discrete steps used by keyboard zoom and the appearance stepper. */
export const ZOOM_STEPS: readonly number[] = [
  0.67, 0.75, 0.8, 0.85, 0.9, 0.95, 1, 1.1, 1.2, 1.3, 1.45, 1.6, 1.8, 2, 2.25, 2.5,
];

export function clampZoom(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return ZOOM_DEFAULT;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, value));
}

/** Snap a free-form zoom (pinch result, persisted value) to the nearest step. */
export function snapZoom(value: number): number {
  const clamped = clampZoom(value);
  let best = ZOOM_STEPS[0];
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const step of ZOOM_STEPS) {
    const distance = Math.abs(Math.log(step / clamped));
    if (distance < bestDistance) {
      bestDistance = distance;
      best = step;
    }
  }
  return best;
}

/** One keyboard step in the given direction from the nearest current step. */
export function stepZoom(current: number, direction: 1 | -1): number {
  const snapped = snapZoom(current);
  const index = ZOOM_STEPS.indexOf(snapped);
  const next = ZOOM_STEPS[Math.min(ZOOM_STEPS.length - 1, Math.max(0, index + direction))];
  return next ?? ZOOM_DEFAULT;
}

export type ZoomIntent = 'in' | 'out' | 'reset';

/**
 * The zoom intent of a keyboard event, or null. Matches the primary modifier
 * (Command on macOS, Control elsewhere) via ctrlKey/metaKey so either works,
 * and accepts both shift variants of the =/+ keys ('=' and '+', '-' and '_').
 */
export function zoomIntentFromKeyEvent(e: {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
}): ZoomIntent | null {
  if (!e.ctrlKey && !e.metaKey) return null;
  if (e.key === '+' || e.key === '=') return 'in';
  if (e.key === '-' || e.key === '_') return 'out';
  if (e.key === '0') return 'reset';
  return null;
}

/** Multiplicative factor for one ctrl+wheel (pinch) delta. */
export function pinchFactorFromDeltaY(deltaY: number, deltaMode = 0): number {
  const lines = deltaMode === 1 ? deltaY * 16 : deltaY;
  const clamped = Math.max(-60, Math.min(60, lines));
  return Math.exp(-clamped * 0.0025);
}

export function formatZoomPercent(zoom: number): string {
  return `${Math.round(clampZoom(zoom) * 100)}%`;
}
