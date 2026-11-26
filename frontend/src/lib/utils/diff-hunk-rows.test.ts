import { describe, expect, it } from 'vitest';
import { diffRowsForHunk, rowAnchors } from './diff-hunk-rows';

describe('diff hunk rows', () => {
  it('numbers old and new sides independently', () => {
    const rows = diffRowsForHunk({
      oldStart: 5,
      newStart: 7,
      lines: [' a', '-b', '-c', '+B', ' d', '\\ No newline at end of file'],
    });
    expect(rows.map((r) => [r.kind, r.oldLine, r.newLine, r.text])).toEqual([
      ['context', 5, 7, 'a'],
      ['remove', 6, null, 'b'],
      ['remove', 7, null, 'c'],
      ['add', null, 8, 'B'],
      ['context', 8, 9, 'd'],
      ['meta', null, null, '\\ No newline at end of file'],
    ]);
    expect(rowAnchors(rows[0])).toEqual(['new:7', 'old:5']);
    expect(rowAnchors(rows[1])).toEqual(['old:6']);
    expect(rowAnchors(rows[5])).toEqual([]);
  });
});
