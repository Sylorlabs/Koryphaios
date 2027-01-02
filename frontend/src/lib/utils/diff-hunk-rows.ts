// Line numbering for one structured diff hunk, so a review comment can be
// anchored to an exact line on the old (pre-image) or new (post-image) side.

import type { GitDiffHunk, ReviewCommentSide } from '@koryphaios/shared';

export interface DiffRow {
  kind: 'context' | 'add' | 'remove' | 'meta';
  /** Line in the pre-image, or null for an added/meta line. */
  oldLine: number | null;
  /** Line in the post-image, or null for a removed/meta line. */
  newLine: number | null;
  /** Line text without its diff prefix. */
  text: string;
}

export function diffRowsForHunk(
  hunk: Pick<GitDiffHunk, 'oldStart' | 'newStart' | 'lines'>,
): DiffRow[] {
  let oldLine = hunk.oldStart;
  let newLine = hunk.newStart;
  const rows: DiffRow[] = [];
  for (const line of hunk.lines) {
    const prefix = line.charAt(0);
    const text = line.slice(1);
    if (prefix === '+') {
      rows.push({ kind: 'add', oldLine: null, newLine: newLine++, text });
    } else if (prefix === '-') {
      rows.push({ kind: 'remove', oldLine: oldLine++, newLine: null, text });
    } else if (prefix === '\\') {
      rows.push({ kind: 'meta', oldLine: null, newLine: null, text: line });
    } else {
      rows.push({ kind: 'context', oldLine: oldLine++, newLine: newLine++, text });
    }
  }
  return rows;
}

/** `side:line` keys a comment can be anchored to on this row. */
export function rowAnchors(row: DiffRow): string[] {
  const anchors: string[] = [];
  if (row.newLine !== null) anchors.push(anchorKey('new', row.newLine));
  if (row.oldLine !== null) anchors.push(anchorKey('old', row.oldLine));
  return anchors;
}

export function anchorKey(side: ReviewCommentSide, line: number): string {
  return `${side}:${line}`;
}
