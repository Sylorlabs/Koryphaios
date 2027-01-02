/**
 * Interface zoom shared by the keyboard shortcuts and appearance settings.
 * The theme store owns the persisted value.
 */

import { ZOOM_DEFAULT, ZOOM_STEPS, clampZoom, toZoomScale } from '@koryphaios/shared';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { isPreviewPreferenceMode } from '$lib/utils/preview-preference-storage';
export { ZOOM_DEFAULT, ZOOM_MIN, ZOOM_MAX, ZOOM_STEPS, clampZoom } from '@koryphaios/shared';

let nativeZoomUpdate = Promise.resolve();
let nativeZoom = 1;
let windowScale = 1;

/** Grow the interface when both dimensions afford it. Keep compact windows legible. */
export function windowZoomMultiplier(width: number, height: number): number {
  const safeWidth = Number.isFinite(width) ? Math.max(0, width) : 0;
  const safeHeight = Number.isFinite(height) ? Math.max(0, height) : 0;
  return Math.min(3.5, Math.max(1, Math.min(safeWidth / 1280, safeHeight / 900)));
}

export function observeAppZoom(root: HTMLElement): () => void {
  const isDesktop = !isPreviewPreferenceMode() && '__TAURI_INTERNALS__' in window;
  let frame = 0;
  let revision = 0;

  async function measure() {
    const current = ++revision;
    let width = window.innerWidth;
    let height = window.innerHeight;
    if (isDesktop) {
      try {
        // DOM viewport dimensions change under page zoom. The native content
        // bounds are independent of both page zoom and trackpad magnification.
        const desktop = getCurrentWindow();
        const [size, density] = await Promise.all([desktop.innerSize(), desktop.scaleFactor()]);
        width = size.width / density;
        height = size.height / density;
      } catch (error) {
        console.warn('Could not measure the desktop window for interface zoom', error);
        return;
      }
    }
    if (current !== revision) return;
    windowScale = windowZoomMultiplier(width, height);
    applyAppZoom(root, Number(root.style.getPropertyValue('--app-zoom')) || ZOOM_DEFAULT);
  }

  function resize() {
    if (frame) cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      frame = 0;
      void measure();
    });
  }

  window.addEventListener('resize', resize);
  void measure();
  return () => {
    revision++;
    if (frame) cancelAnimationFrame(frame);
    window.removeEventListener('resize', resize);
  };
}

/** Page zoom scales text, fixed-size controls and SVGs in the same layout pass. */
export function applyAppZoom(root: HTMLElement, preference: number): void {
  root.style.setProperty('--app-zoom', String(preference));
  const zoom = Number((preference * windowScale).toFixed(6));
  const scale = String(zoom);
  if (root.style.getPropertyValue('--app-render-zoom') === scale) return;
  root.style.setProperty('--app-render-zoom', scale);

  if (isPreviewPreferenceMode() || !('__TAURI_INTERNALS__' in window)) {
    root.style.setProperty('--app-css-zoom', scale);
    return;
  }

  nativeZoomUpdate = nativeZoomUpdate.then(async () => {
    if (root.style.getPropertyValue('--app-render-zoom') !== scale) return;
    try {
      await getCurrentWebview().setZoom(zoom);
      nativeZoom = zoom;
      root.style.removeProperty('--app-css-zoom');
    } catch (error) {
      console.warn('Could not apply native interface zoom', error);
      if (root.style.getPropertyValue('--app-render-zoom') === scale) {
        root.style.setProperty('--app-css-zoom', String(zoom / nativeZoom));
      }
    }
  });
}

/** The native scale converts DOM coordinates into desktop window points. */
export function nativeAppZoom(): number {
  return nativeZoom;
}

/** Converts viewport measurements to CSS layout units in ordinary browsers. */
export function appCssZoom(): number {
  return Number(document.documentElement.style.getPropertyValue('--app-css-zoom')) || 1;
}

/** Move to the next preset in this direction, including from custom values. */
export function stepZoom(current: number, direction: 1 | -1): number {
  const zoom = clampZoom(current);
  const next =
    direction === 1
      ? ZOOM_STEPS.find((step) => step > zoom)
      : ZOOM_STEPS.findLast((step) => step < zoom);
  return next ?? zoom;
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

export function formatZoomPercent(zoom: number): string {
  return `${Number(((clampZoom(zoom) / ZOOM_DEFAULT) * 100).toFixed(2))}%`;
}

export function parseZoomPercent(input: string): number | undefined {
  const match = /^(\d+(?:[.,]\d{1,2})?)\s*%?$/.exec(input.trim());
  if (!match) return;
  const percent = Number(match[1].replace(',', '.'));
  if (Number.isFinite(percent) && percent > 0) return clampZoom(toZoomScale(percent));
}
