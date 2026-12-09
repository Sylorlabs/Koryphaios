import { describe, expect, it } from 'vitest';
import { forkAnchorsForFailedRows, rowIdForMessage } from './fork-anchors';

describe('fork anchors', () => {
  it('anchors a failed turn’s error row at the last persisted message before it', () => {
    const rows = [
      { id: 'err-0', type: 'error', metadata: {} },
      { id: 'u1', type: 'user_message', metadata: { messageId: 'm1' } },
      { id: 'a1', type: 'content', metadata: { messageId: 'm2' } },
      { id: 'u2', type: 'user_message', metadata: { messageId: 'm3' } },
      { id: 'err-1', type: 'error', metadata: { source: 'agent' } },
      { id: 'note', type: 'system', metadata: {} },
    ];
    const anchors = forkAnchorsForFailedRows(rows);
    expect(anchors.get('err-1')).toBe('m3');
    // Nothing finished before the first error, so it has no fork point.
    expect(anchors.has('err-0')).toBe(false);
    expect(anchors.has('note')).toBe(false);
  });

  it('finds a row by its own message id or a response variant id', () => {
    const rows = [
      { id: 'r1', type: 'content', metadata: { messageId: 'm1' } },
      {
        id: 'r2',
        type: 'content',
        metadata: { messageId: 'm2', responseVariants: [{ id: 'v-a' }, { id: 'v-b' }] },
      },
    ];
    expect(rowIdForMessage(rows, 'm1')).toBe('r1');
    expect(rowIdForMessage(rows, 'v-b')).toBe('r2');
    expect(rowIdForMessage(rows, 'missing')).toBeUndefined();
  });
});
