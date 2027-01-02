import { describe, expect, it } from 'vitest';
import {
  ZOOM_MAX,
  ZOOM_MIN,
  ZOOM_DEFAULT,
  clampZoom,
  windowZoomMultiplier,
  formatZoomPercent,
  parseZoomPercent,
  stepZoom,
  zoomIntentFromKeyEvent,
} from './app-zoom';

describe('app zoom scaling', () => {
  it('fills large viewports and responds without a delayed resize debounce', () => {
    expect(windowZoomMultiplier(1280, 900)).toBe(1);
    expect(windowZoomMultiplier(1920, 1200)).toBeCloseTo(1.333333);
    expect(windowZoomMultiplier(3840, 2160)).toBe(2.4);
    expect(windowZoomMultiplier(7680, 4320)).toBe(3.5);
    expect(windowZoomMultiplier(Number.NaN, Number.NaN)).toBe(1);
  });
});

describe('app zoom steps', () => {
  it('clamps to the supported range and defaults on invalid input', () => {
    expect(clampZoom(0)).toBe(ZOOM_DEFAULT);
    expect(clampZoom(Number.NaN)).toBe(ZOOM_DEFAULT);
    expect(clampZoom(-5)).toBe(ZOOM_DEFAULT);
    expect(clampZoom(0.1)).toBe(ZOOM_MIN);
    expect(clampZoom(99)).toBe(ZOOM_MAX);
    expect(clampZoom(1.2)).toBe(1.2);
  });

  it('steps in both directions and stops at the ends', () => {
    expect(stepZoom(ZOOM_DEFAULT, 1)).toBe(0.715);
    expect(stepZoom(ZOOM_DEFAULT, -1)).toBe(0.585);
    expect(stepZoom(ZOOM_MAX, 1)).toBe(ZOOM_MAX);
    expect(stepZoom(ZOOM_MIN, -1)).toBe(ZOOM_MIN);
    expect(stepZoom(0.7, 1)).toBe(0.715);
    expect(stepZoom(0.7, -1)).toBe(0.65);
  });

  it('formats a percent label', () => {
    expect(formatZoomPercent(0.65)).toBe('100%');
    expect(formatZoomPercent(1.3)).toBe('200%');
  });

  it('accepts custom percentages and bounds them to the supported range', () => {
    expect(parseZoomPercent(' 105% ')).toBe(0.6825);
    expect(parseZoomPercent('105,5')).toBe(0.68575);
    expect(parseZoomPercent('10')).toBe(ZOOM_MIN);
    expect(parseZoomPercent('999')).toBe(ZOOM_MAX);
    expect(parseZoomPercent('nope')).toBeUndefined();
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
