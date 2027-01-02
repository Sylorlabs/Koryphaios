import { describe, expect, it } from 'vitest';
import { dropEdgeForPointer, reorderChatIds, reorderIdsByEdge } from './sidebar-utils';

describe('reorderChatIds', () => {
  it('moves a dragged chat to the target position', () => {
    expect(reorderChatIds(['a', 'b', 'c'], [], 'c', 'a')).toEqual(['c', 'a', 'b']);
    // Dragging from early to late lands the dragged chat after the target.
    expect(reorderChatIds(['a', 'b', 'c'], [], 'a', 'c')).toEqual(['b', 'c', 'a']);
  });

  it('honours a saved order over the live order', () => {
    expect(reorderChatIds(['a', 'b', 'c'], ['c', 'b', 'a'], 'a', 'c')).toEqual(['a', 'c', 'b']);
  });

  it('reorders a chat created after the saved order was written', () => {
    // The saved order predates 'new', which the sidebar shows on top; a stale
    // base would report -1 and drop the drag silently, which this prevents.
    expect(reorderChatIds(['new', 'a', 'b'], ['a', 'b'], 'new', 'b')).toEqual(['a', 'b', 'new']);
    expect(reorderChatIds(['new', 'a', 'b'], ['a', 'b'], 'a', 'new')).toEqual(['a', 'new', 'b']);
  });

  it('keeps chats dropped onto a row that follows a deleted gap', () => {
    // 'gone' was saved between 'a' and 'b' and is now deleted; the drag still
    // resolves against the surviving live ids instead of failing.
    expect(reorderChatIds(['a', 'b'], ['gone', 'b', 'a'], 'a', 'a')).toBeNull();
    expect(reorderChatIds(['a', 'b'], ['gone', 'b', 'a'], 'b', 'a')).toEqual(['a', 'b']);
  });

  it('returns null for a no-op or an unknown chat', () => {
    expect(reorderChatIds(['a', 'b'], [], 'a', 'a')).toBeNull();
    expect(reorderChatIds(['a', 'b'], [], 'missing', 'a')).toBeNull();
    expect(reorderChatIds(['a', 'b'], [], 'a', 'missing')).toBeNull();
  });

  it('does not mutate its inputs', () => {
    const live = ['a', 'b', 'c'];
    const saved = ['c', 'b', 'a'];
    reorderChatIds(live, saved, 'a', 'c');
    expect(live).toEqual(['a', 'b', 'c']);
    expect(saved).toEqual(['c', 'b', 'a']);
  });
});

describe('reorderIdsByEdge', () => {
  it('inserts before or after the target based on the pointer edge', () => {
    expect(reorderIdsByEdge(['a', 'b', 'c'], [], 'c', 'a', 'before')).toEqual(['c', 'a', 'b']);
    expect(reorderIdsByEdge(['a', 'b', 'c'], [], 'a', 'c', 'after')).toEqual(['b', 'c', 'a']);
    expect(reorderIdsByEdge(['a', 'b', 'c'], [], 'a', 'b', 'after')).toEqual(['b', 'a', 'c']);
    expect(reorderIdsByEdge(['a', 'b', 'c'], [], 'c', 'b', 'before')).toEqual(['a', 'c', 'b']);
  });

  it('reconciles a stale saved order against live ids', () => {
    expect(reorderIdsByEdge(['new', 'a', 'b'], ['a', 'b'], 'new', 'b', 'after')).toEqual([
      'a',
      'b',
      'new',
    ]);
    expect(reorderIdsByEdge(['a', 'b'], ['gone', 'b', 'a'], 'b', 'a', 'before')).toEqual([
      'b',
      'a',
    ]);
    // A list that shows unordered ids first reconciles them in display order.
    expect(
      reorderIdsByEdge(['new', 'a', 'b'], ['a', 'b'], 'new', 'b', 'after', {
        unorderedFirst: true,
      }),
    ).toEqual(['a', 'b', 'new']);
  });

  it('returns null for a no-op or unknown id', () => {
    expect(reorderIdsByEdge(['a', 'b'], [], 'a', 'a', 'before')).toBeNull();
    expect(reorderIdsByEdge(['a', 'b'], [], 'missing', 'a', 'before')).toBeNull();
    expect(reorderIdsByEdge(['a', 'b'], [], 'a', 'missing', 'after')).toBeNull();
  });
});

describe('dropEdgeForPointer', () => {
  it('uses the top half for before and the bottom half for after', () => {
    expect(dropEdgeForPointer(10, 0, 40)).toBe('before');
    expect(dropEdgeForPointer(30, 0, 40)).toBe('after');
  });
});
