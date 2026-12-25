import { describe, expect, it } from 'vitest';
import {
  MIN_VISIBLE_FRACTION,
  chatIdForDigit,
  isEditableTarget,
  jumpDigitForEvent,
  pickMostVisibleProject,
  visibleHeight,
  type ProjectVisibility,
  type RectLike,
} from './shortcut-chat-jump';

const CONTAINER: RectLike = { top: 0, bottom: 600, height: 600 };

function project(
  key: string,
  top: number,
  height: number,
  chatIds: string[] = [`${key}-a`, `${key}-b`, `${key}-c`],
): ProjectVisibility {
  return { projectKey: key, rect: { top, bottom: top + height, height }, chatIds };
}

describe('visibleHeight', () => {
  it('overlaps the section with the container', () => {
    expect(visibleHeight({ top: -50, bottom: 150, height: 200 }, CONTAINER)).toBe(150);
    expect(visibleHeight({ top: 500, bottom: 700, height: 200 }, CONTAINER)).toBe(100);
    expect(visibleHeight({ top: 100, bottom: 300, height: 200 }, CONTAINER)).toBe(200);
    expect(visibleHeight({ top: 700, bottom: 900, height: 200 }, CONTAINER)).toBe(0);
    expect(visibleHeight({ top: -300, bottom: -100, height: 200 }, CONTAINER)).toBe(0);
  });
});

describe('pickMostVisibleProject', () => {
  it('picks the project with the greatest visible height', () => {
    const a = project('a', 0, 400);
    const b = project('b', 400, 400);
    // b shows 200px, a shows 400px.
    expect(pickMostVisibleProject([a, b], CONTAINER)?.projectKey).toBe('a');
    // Scroll so b dominates.
    expect(pickMostVisibleProject([project('a', -300, 400), project('b', 100, 400)], CONTAINER)?.projectKey).toBe('b');
  });

  it('ignores a peeking edge below the visible fraction threshold', () => {
    // A tall section with only a sliver showing must not beat a fully visible
    // one, and a lone sliver below threshold still wins when it is the only
    // candidate with any visibility.
    const tall = project('tall', -980, 1000); // 20px of 1000 visible
    const small = project('small', 20, 100); // fully visible
    expect(pickMostVisibleProject([tall, small], CONTAINER)?.projectKey).toBe('small');
    expect(pickMostVisibleProject([tall], CONTAINER)?.projectKey).toBe('tall');
  });

  it('requires the threshold fraction unless it is the only visible candidate', () => {
    expect(MIN_VISIBLE_FRACTION).toBe(0.25);
    // 10% visible vs 20% visible: neither clears the bar, so the larger
    // visible height wins rather than nothing.
    const a = project('a', -900, 1000); // 100px, 10%
    const b = project('b', -800, 1000); // 200px, 20%
    expect(pickMostVisibleProject([a, b], CONTAINER)?.projectKey).toBe('b');
  });

  it('breaks exact ties toward the project containing the active chat', () => {
    const a = project('a', 0, 300);
    const b = project('b', 300, 300);
    expect(pickMostVisibleProject([a, b], CONTAINER, 'b')?.projectKey).toBe('b');
    expect(pickMostVisibleProject([a, b], CONTAINER, 'a')?.projectKey).toBe('a');
    // No active project: first in list order.
    expect(pickMostVisibleProject([a, b], CONTAINER)?.projectKey).toBe('a');
  });

  it('returns null when nothing is visible', () => {
    expect(pickMostVisibleProject([project('a', 700, 200)], CONTAINER)).toBeNull();
    expect(pickMostVisibleProject([], CONTAINER)).toBeNull();
  });

  it('skips zero-height sections', () => {
    const a = project('a', 100, 0);
    const b = project('b', 100, 200);
    expect(pickMostVisibleProject([a, b], CONTAINER)?.projectKey).toBe('b');
  });
});

describe('chatIdForDigit', () => {
  const chats = ['c1', 'c2', 'c3'];

  it('maps digits to recency order', () => {
    expect(chatIdForDigit(chats, 1)).toBe('c1');
    expect(chatIdForDigit(chats, 2)).toBe('c2');
    expect(chatIdForDigit(chats, 3)).toBe('c3');
  });

  it('is a no-op past the end and for out-of-range digits', () => {
    expect(chatIdForDigit(chats, 4)).toBeNull();
    expect(chatIdForDigit(chats, 0)).toBeNull();
    expect(chatIdForDigit(chats, 10)).toBeNull();
    expect(chatIdForDigit([], 1)).toBeNull();
  });

  it('is a no-op when the target is already open', () => {
    expect(chatIdForDigit(chats, 2, 'c2')).toBeNull();
    expect(chatIdForDigit(chats, 1, 'c2')).toBe('c1');
  });
});

describe('jumpDigitForEvent', () => {
  const base = {
    key: '1',
    code: 'Digit1',
    ctrlKey: false,
    metaKey: true,
    shiftKey: false,
    altKey: false,
    repeat: false,
    isComposing: false,
  };

  it('accepts a clean primary-modifier digit press', () => {
    expect(jumpDigitForEvent(base)).toBe(1);
    expect(jumpDigitForEvent({ ...base, metaKey: false, ctrlKey: true, key: '9', code: 'Digit9' })).toBe(9);
  });

  it('rejects typing-adjacent chords and repeats', () => {
    expect(jumpDigitForEvent({ ...base, shiftKey: true })).toBeNull();
    expect(jumpDigitForEvent({ ...base, altKey: true })).toBeNull();
    expect(jumpDigitForEvent({ ...base, repeat: true })).toBeNull();
    expect(jumpDigitForEvent({ ...base, isComposing: true })).toBeNull();
    expect(jumpDigitForEvent({ ...base, ctrlKey: true })).toBeNull(); // both modifiers
    expect(jumpDigitForEvent({ ...base, metaKey: false })).toBeNull(); // neither
  });

  it('falls back to the key when the code is not a digit row key', () => {
    expect(jumpDigitForEvent({ ...base, code: 'Numpad2', key: '2' })).toBe(2);
    expect(jumpDigitForEvent({ ...base, code: 'Numpad2', key: '!' })).toBeNull();
  });
});

describe('isEditableTarget', () => {
  it('flags text entry surfaces', () => {
    expect(isEditableTarget({ tagName: 'INPUT' })).toBe(true);
    expect(isEditableTarget({ tagName: 'textarea' })).toBe(true);
    expect(isEditableTarget({ tagName: 'SELECT' })).toBe(true);
    expect(isEditableTarget({ tagName: 'DIV', isContentEditable: true })).toBe(true);
  });

  it('passes ordinary elements through', () => {
    expect(isEditableTarget({ tagName: 'DIV', isContentEditable: false })).toBe(false);
    expect(isEditableTarget({ tagName: 'BUTTON' })).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
    expect(isEditableTarget(undefined)).toBe(false);
    expect(isEditableTarget({})).toBe(false);
  });
});
