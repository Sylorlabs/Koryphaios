import { describe, expect, it } from 'vitest';
import {
  ZOOM_MAX,
  ZOOM_MIN,
  clampZoom,
  formatZoomPercent,
  pinchFactorFromDeltaY,
  snapZoom,
  stepZoom,
  zoomIntentFromKeyEvent,
} from './app-zoom';

describe('app zoom steps', () => {
  it('clamps to the supported range and defaults on invalid input', () => {
    expect(clampZoom(0)).toBe(1);
    expect(clampZoom(Number.NaN)).toBe(1);
    expect(clampZoom(-5)).toBe(1);
    expect(clampZoom(0.1)).toBe(ZOOM_MIN);
    expect(clampZoom(99)).toBe(ZOOM_MAX);
    expect(clampZoom(1.2)).toBe(1.2);
  });

  it('snaps to the nearest step (log distance) and clamps', () => {
    expect(snapZoom(1)).toBe(1);
    expect(snapZoom(1.04)).toBe(1);
    expect(snapZoom(1.07)).toBe(1.1);
    expect(snapZoom(0.01)).toBe(ZOOM_MIN);
    expect(snapZoom(50)).toBe(ZOOM_MAX);
  });

  it('steps in both directions and stops at the ends', () => {
    expect(stepZoom(1, 1)).toBe(1.1);
    expect(stepZoom(1, -1)).toBe(0.95);
    expect(stepZoom(ZOOM_MAX, 1)).toBe(ZOOM_MAX);
    expect(stepZoom(ZOOM_MIN, -1)).toBe(ZOOM_MIN);
    expect(stepZoom(1.13, 1)).toBe(1.2);
  });

  it('formats a percent label', () => {
    expect(formatZoomPercent(1)).toBe('100%');
    expect(formatZoomPercent(1.3)).toBe('130%');
  });
});

describe('zoomIntentFromKeyEvent', () => {
  const ev = (key: string, ctrlKey = false, metaKey = false) => ({ key, ctrlKey, metaKey });

  it('requires the primary modifier', () => {
    expect(zoomIntentFromKeyEvent(ev('+'))).toBeNull();
    expect(zoomIntentFromKeyEvent(ev('+', true))).toBe('in');
    expect(zoomIntentFromKeyEvent(ev('=', false, true))).toBe('in');
  });

  it('accepts unshifted and shifted spellings of the keys', () => {
    expect(zoomIntentFromKeyEvent(ev('=', true))).toBe('in');
    expect(zoomIntentFromKeyEvent(ev('-', true))).toBe('out');
    expect(zoomIntentFromKeyEvent(ev('_', true))).toBe('out');
    expect(zoomIntentFromKeyEvent(ev('0', true))).toBe('reset');
    expect(zoomIntentFromKeyEvent(ev('x', true))).toBeNull();
  });
});

describe('pinchFactorFromDeltaY', () => {
  it('grows on pinch-out (negative deltaY) and shrinks on pinch-in', () => {
    expect(pinchFactorFromDeltaY(-100)).toBeGreaterThan(1);
    expect(pinchFactorFromDeltaY(100)).toBeLessThan(1);
    expect(pinchFactorFromDeltaY(0)).toBe(1);
  });

  it('is bounded so one axis jump cannot slam the zoom', () => {
    const factor = pinchFactorFromDeltaY(-1000);
    expect(factor).toBeLessThanOrEqual(Math.exp(60 * 0.0025));
  });

  it('treats line-mode deltas as lines', () => {
    expect(pinchFactorFromDeltaY(1, 1)).toBeLessThan(1);
    expect(pinchFactorFromDeltaY(1, 1)).toBe(pinchFactorFromDeltaY(16, 0));
  });
});
