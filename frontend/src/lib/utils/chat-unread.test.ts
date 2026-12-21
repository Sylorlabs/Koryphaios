import { describe, expect, it } from 'vitest';
import { ChatUnreadTracker } from './chat-unread';

describe('ChatUnreadTracker', () => {
  it('marks a background chat unread when its turn settles', () => {
    const tracker = new ChatUnreadTracker();
    tracker.observe('a', 'idle', false);
    tracker.observe('a', 'streaming', false);
    expect(tracker.unread.has('a')).toBe(false);
    expect(tracker.observe('a', 'done', false)).toBe(true);
    expect(tracker.unread.has('a')).toBe(true);
  });

  it('never marks the open chat, and opening clears the marker', () => {
    const tracker = new ChatUnreadTracker();
    tracker.observe('a', 'thinking', true);
    tracker.observe('a', 'done', true);
    expect(tracker.unread.has('a')).toBe(false);

    tracker.observe('b', 'thinking', false);
    tracker.observe('b', 'error', false);
    expect(tracker.unread.has('b')).toBe(true);
    expect(tracker.observe('b', 'error', true)).toBe(true);
    expect(tracker.unread.has('b')).toBe(false);
  });

  it('does not mark a chat on its first observation', () => {
    const tracker = new ChatUnreadTracker();
    expect(tracker.observe('a', 'done', false)).toBe(false);
    expect(tracker.unread.size).toBe(0);
  });

  it('keeps sessions isolated and forgets removed ones', () => {
    const tracker = new ChatUnreadTracker();
    tracker.observe('a', 'streaming', false);
    tracker.observe('b', 'streaming', false);
    tracker.observe('a', 'done', false);
    expect([...tracker.unread]).toEqual(['a']);
    expect(tracker.retain(['b'])).toBe(true);
    expect(tracker.unread.size).toBe(0);
  });

  it('marks a chat unread by hand and clears it on read', () => {
    const tracker = new ChatUnreadTracker();
    expect(tracker.markUnread('a')).toBe(true);
    expect(tracker.unread.has('a')).toBe(true);
    // Already unread: nothing changed, so callers do not re-render.
    expect(tracker.markUnread('a')).toBe(false);
    expect(tracker.clear('a')).toBe(true);
    expect(tracker.unread.has('a')).toBe(false);
  });

  it('keeps a manual unread mark while the chat is open', () => {
    // Marking unread from the menu is a reminder to come back, so merely
    // opening the chat must not erase it the way an automatic mark is.
    const tracker = new ChatUnreadTracker();
    tracker.markUnread('a');
    expect(tracker.observe('a', 'idle', true)).toBe(false);
    expect(tracker.unread.has('a')).toBe(true);
    // Opening the row again after the mark is cleared does clear it.
    expect(tracker.clear('a')).toBe(true);
    expect(tracker.observe('a', 'idle', true)).toBe(false);
  });
});
