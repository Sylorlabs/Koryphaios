// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  computeStreamingSegmentsFast,
  computeStreamingSegmentsIncremental,
  computeStreamingSegmentsIncrementalFast,
  type StreamingSegmentsSnapshot,
} from './streaming-segments';
import { findDuplicateKeys } from './keyed-identity';

// Identity audit for FeedEntry's keyed {#each streamingSegments as seg
// (seg.id)}: ids must be unique within every emitted snapshot and stable for
// completed blocks, or the keyed each either crashes (each_key_duplicate) or
// remounts rendered rich blocks mid-stream.
describe('streaming segment keyed identity', () => {
  const RICH_STREAM =
    'Intro text\n```color\n#ff0000 Red\n#00ff00 Green\n```\nBetween\n' +
    '```chart\n{"type":"bar","labels":["A"],"datasets":[{"data":[1]}]}\n```\n' +
    '```html\n<div>card</div>\n```\nDone!';

  function feed(
    text: string,
    step: number,
    fast: boolean,
  ): { snap: StreamingSegmentsSnapshot; dupesSeen: string[][] } {
    const next = fast
      ? computeStreamingSegmentsIncrementalFast
      : computeStreamingSegmentsIncremental;
    let snap: StreamingSegmentsSnapshot | null = null;
    const dupesSeen: string[][] = [];
    for (let i = step; i < text.length + step; i += step) {
      snap = next(snap, text.slice(0, Math.min(i, text.length)));
      const dupes = findDuplicateKeys(snap.segments, (seg) => String(seg.id));
      if (dupes.length > 0) dupesSeen.push(dupes);
    }
    return { snap: snap!, dupesSeen };
  }

  it('never emits duplicate segment ids while streaming token-by-token', () => {
    for (const step of [1, 5, 37]) {
      for (const fast of [true, false]) {
        const { dupesSeen } = feed(RICH_STREAM, step, fast);
        expect(dupesSeen).toEqual([]);
      }
    }
  });

  it('keeps completed block ids stable across appends so keyed rows are not remounted', () => {
    const open = 'Before\n```color\n#f00 Red\n```\nTail';
    let snap = computeStreamingSegmentsIncrementalFast(null, open);
    const blockId = snap.segments.find((s) => s.kind === 'block')?.id;
    expect(blockId).toBeDefined();

    snap = computeStreamingSegmentsIncrementalFast(snap, `${open} grows`);
    snap = computeStreamingSegmentsIncrementalFast(
      snap,
      `${open} grows more\n` + '```color\n#0f0 G\n```\n',
    );
    const ids = snap.segments.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    // The first block keeps its id even as a second block arrives after it.
    expect(snap.segments.find((s) => s.id === blockId)?.html).toContain('kory-color');
    expect(snap.segments.filter((s) => s.kind === 'block')).toHaveLength(2);
  });

  it('reuses the same id for the trailing text segment as it grows', () => {
    let snap = computeStreamingSegmentsIncrementalFast(null, 'Head\n```color\n#f00 Red\n```\nTail');
    const tailId = snap.segments.at(-1)?.id;
    snap = computeStreamingSegmentsIncrementalFast(
      snap,
      'Head\n```color\n#f00 Red\n```\nTail more',
    );
    // The unstable tail keeps its key — it is the same logical segment being
    // appended to — so its keyed DOM node updates instead of remounting.
    expect(snap.segments.at(-1)?.id).toBe(tailId);
    expect(snap.segments.at(-1)?.html).toContain('Tail more');
  });

  it('still emits unique ids after a non-append edit forces a full rescan', () => {
    const edited = `REWRITTEN ${RICH_STREAM}`;
    let snap = computeStreamingSegmentsIncrementalFast(null, RICH_STREAM.slice(0, 40));
    snap = computeStreamingSegmentsIncrementalFast(snap, edited);
    const ids = snap.segments.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(snap.segments).toEqual(computeStreamingSegmentsFast(edited));
  });
});
