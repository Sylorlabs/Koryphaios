import { describe, expect, it } from 'vitest';
import { reorderChatIds } from './sidebar-utils';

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
    // The saved order predates 'new'; a stale base would report -1 and drop
    // the drag silently, which is the bug this reconciliation prevents.
    expect(reorderChatIds(['new', 'a', 'b'], ['a', 'b'], 'new', 'b')).toEqual(['a', 'new', 'b']);
    expect(reorderChatIds(['a', 'b', 'new'], ['a', 'b'], 'new', 'a')).toEqual(['new', 'a', 'b']);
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
