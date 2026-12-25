import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { activityGlyphs } from './activity-glyphs';

// import.meta.url is a Vite dev-server URL under vitest, not file://; the
// test process cwd is the frontend package root.
const css = readFileSync(join(process.cwd(), 'src/lib/components/activity-glyphs.css'), 'utf8');

interface Point { x: number; y: number }

// The single shared polyline every number below is derived from.
const VERTICES: Point[] = [
  { x: 3.0, y: 20.7 }, { x: 5.1, y: 16.9 }, { x: 7.5, y: 18.3 }, { x: 9.6, y: 14.5 },
  { x: 12.0, y: 15.9 }, { x: 14.1, y: 12.1 }, { x: 16.5, y: 13.5 }, { x: 18.0, y: 10.4 },
];
const TIP = VERTICES[0];
const WRITE_END_PCT = 86; // both animations finish writing here, then hold

function arcFractions(points: Point[]): number[] {
  const lens = points.slice(1).map((p, i) => Math.hypot(p.x - points[i].x, p.y - points[i].y));
  const total = lens.reduce((a, b) => a + b, 0);
  const cum = [0];
  for (const l of lens) cum.push(cum[cum.length - 1] + l);
  return cum.map((c) => c / total);
}

function keyframeBlock(name: string): string {
  const start = css.indexOf(`@keyframes ${name}`);
  expect(start, `missing @keyframes ${name}`).toBeGreaterThan(-1);
  const open = css.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}' && --depth === 0) return css.slice(open, i + 1);
  }
  throw new Error(`unterminated @keyframes ${name}`);
}

interface Stop { pct: number; body: string }

function stops(name: string): Stop[] {
  const block = keyframeBlock(name);
  const out: Stop[] = [];
  // Handles grouped selectors too: "86%, 100% { ... }" yields two stops.
  const re = /((?:[\d.]+%\s*,?\s*)+)\{([^}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(block)) !== null) {
    for (const sel of m[1].split(',')) {
      const pct = parseFloat(sel);
      if (!Number.isNaN(pct)) out.push({ pct, body: m[2] });
    }
  }
  return out.sort((a, b) => a.pct - b.pct);
}

function pencilTranslates(): { pct: number; dx: number; dy: number }[] {
  return stops('agi-pencil-trace').map(({ pct, body }) => {
    const t = body.match(/translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)/);
    expect(t, `pencil stop at ${pct}% has a translate`).not.toBeNull();
    return { pct, dx: parseFloat(t![1]), dy: parseFloat(t![2]) };
  });
}

function inkDashoffsets(): { pct: number; dash: number }[] {
  return stops('agi-ink-write').flatMap(({ pct, body }) => {
    const d = body.match(/stroke-dashoffset:\s*(-?[\d.]+)/);
    return d ? [{ pct, dash: parseFloat(d[1]) }] : [];
  });
}

// Linear interpolation of a keyframe track at time pct (CSS linear timing).
function samplePencil(pct: number): Point {
  const track = pencilTranslates().filter((s) => s.pct <= WRITE_END_PCT);
  if (pct <= track[0].pct) return { x: TIP.x + track[0].dx, y: TIP.y + track[0].dy };
  const last = track[track.length - 1];
  if (pct >= last.pct) return { x: TIP.x + last.dx, y: TIP.y + last.dy };
  for (let i = 1; i < track.length; i++) {
    if (pct <= track[i].pct) {
      const a = track[i - 1], b = track[i];
      const f = (pct - a.pct) / (b.pct - a.pct);
      return { x: TIP.x + a.dx + (b.dx - a.dx) * f, y: TIP.y + a.dy + (b.dy - a.dy) * f };
    }
  }
  throw new Error('unreachable');
}

function sampleInk(pct: number): number {
  const track = inkDashoffsets().filter((s) => s.pct <= WRITE_END_PCT);
  if (pct <= track[0].pct) return track[0].dash;
  const last = track[track.length - 1];
  if (pct >= last.pct) return last.dash;
  for (let i = 1; i < track.length; i++) {
    if (pct <= track[i].pct) {
      const a = track[i - 1], b = track[i];
      const f = (pct - a.pct) / (b.pct - a.pct);
      return a.dash + (b.dash - a.dash) * f;
    }
  }
  throw new Error('unreachable');
}

// Point on the polyline at arc fraction f (what getPointAtLength returns).
function pointAtFraction(f: number): Point {
  const fracs = arcFractions(VERTICES);
  if (f <= 0) return VERTICES[0];
  if (f >= 1) return VERTICES[VERTICES.length - 1];
  for (let i = 1; i < VERTICES.length; i++) {
    if (f <= fracs[i]) {
      const t = (f - fracs[i - 1]) / (fracs[i] - fracs[i - 1]);
      return {
        x: VERTICES[i - 1].x + (VERTICES[i].x - VERTICES[i - 1].x) * t,
        y: VERTICES[i - 1].y + (VERTICES[i].y - VERTICES[i - 1].y) * t,
      };
    }
  }
  throw new Error('unreachable');
}

describe('edit-file pencil tip-lock', () => {
  it('ships the sampled zigzag path and a tip-pivoted pencil in the glyph', () => {
    const svg = activityGlyphs['file-edit'].svg;
    const ink = svg.match(/class="agi-ink"[^>]*\bd="([^"]+)"/);
    expect(ink, 'ink path present').not.toBeNull();
    const nums = ink![1].trim().replace(/^M/, '').split(/\s+/).map(Number);
    const pts: Point[] = [];
    for (let i = 0; i < nums.length; i += 2) pts.push({ x: nums[i], y: nums[i + 1] });
    expect(pts).toEqual(VERTICES);
    // Pencil silhouette: tip, cone shoulders, ferrule band, eraser end.
    expect(svg).toContain('M1.2 10.7h3.6M1.2 12.3h3.6M1.2 12.3v5.4l1.8 3 1.8-3v-5.4');
    // Pivot is the tip, not the icon centre.
    expect(css).toMatch(/\.agi-pencil\s*\{[^}]*transform-origin:\s*3px 20\.7px/);
    expect(css).toMatch(/\.agi-pencil\s*\{[^}]*transform-box:\s*view-box/);
  });

  it('pins every written keyframe to its polyline vertex by arc length', () => {
    const fracs = arcFractions(VERTICES);
    const pencil = pencilTranslates().filter((s) => s.pct <= WRITE_END_PCT);
    const ink = inkDashoffsets().filter((s) => s.pct <= WRITE_END_PCT);
    expect(pencil).toHaveLength(VERTICES.length);
    expect(ink).toHaveLength(VERTICES.length);
    VERTICES.forEach((v, i) => {
      const expectedPct = fracs[i] * WRITE_END_PCT;
      expect(Math.abs(pencil[i].pct - expectedPct), `vertex ${i} pencil pct`)
        .toBeLessThanOrEqual(0.06);
      expect(Math.abs(ink[i].pct - expectedPct), `vertex ${i} ink pct`)
        .toBeLessThanOrEqual(0.06);
      expect(Math.abs(TIP.x + pencil[i].dx - v.x), `vertex ${i} nib x`).toBeLessThan(0.01);
      expect(Math.abs(TIP.y + pencil[i].dy - v.y), `vertex ${i} nib y`).toBeLessThan(0.01);
      expect(Math.abs(ink[i].dash - 100 * (1 - fracs[i])), `vertex ${i} dashoffset`)
        .toBeLessThanOrEqual(0.06);
    });
  });

  it('keeps nib exactly on the ink tip between keyframes (sampled sweep)', () => {
    // Between two vertices both tracks are linear in the same parameter, so
    // the sampled nib must equal getPointAtLength(dashoffset) at every time.
    for (let pct = 0; pct <= WRITE_END_PCT; pct += 0.37) {
      const nib = samplePencil(pct);
      const inkFrac = 1 - sampleInk(pct) / 100;
      const inkTip = pointAtFraction(inkFrac);
      const err = Math.hypot(nib.x - inkTip.x, nib.y - inkTip.y);
      expect(err, `nib/ink-tip error at ${pct.toFixed(2)}%`).toBeLessThan(0.02);
    }
  });

  it('keeps the whole pencil (rotated corners) inside the viewBox at every vertex', () => {
    // Local pencil corners relative to the tip: shoulders, eraser end.
    const corners: Point[] = [
      { x: 0, y: 0 }, { x: -1.8, y: -3 }, { x: 1.8, y: -3 },
      { x: -1.8, y: -10 }, { x: 1.8, y: -10 },
    ];
    const rotations = stops('agi-pencil-trace')
      .filter((s) => s.pct <= WRITE_END_PCT)
      .map((s) => parseFloat(s.body.match(/rotate\((-?[\d.]+)deg\)/)![1]));
    expect(rotations).toHaveLength(VERTICES.length);
    VERTICES.forEach((v, i) => {
      const th = (rotations[i] * Math.PI) / 180;
      const c = Math.cos(th), s = Math.sin(th);
      for (const corner of corners) {
        const x = v.x + corner.x * c - corner.y * s;
        const y = v.y + corner.x * s + corner.y * c;
        expect(x, `vertex ${i} corner (${corner.x},${corner.y}) x in viewBox`).toBeGreaterThanOrEqual(0);
        expect(x, `vertex ${i} corner x < 24`).toBeLessThan(24);
        expect(y, `vertex ${i} corner y in viewBox`).toBeGreaterThanOrEqual(0);
        expect(y, `vertex ${i} corner y < 24`).toBeLessThan(24);
      }
    });
  });

  it('finishes writing at 86% on both tracks and holds', () => {
    const pencil = pencilTranslates();
    const ink = inkDashoffsets();
    expect(pencil[pencil.length - 1].pct).toBe(100);
    expect(pencil[pencil.length - 2].pct).toBe(WRITE_END_PCT);
    expect(ink[ink.length - 2].dash).toBe(0);
    expect(ink[ink.length - 1].pct).toBe(100);
  });
});
