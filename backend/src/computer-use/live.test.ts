import { afterEach, describe, expect, test } from 'bun:test';
import type { ComputerTarget } from '@koryphaios/shared';
import { stopComputerUse } from './control';
import { computerLiveSnapshot, endComputerActivity, noteComputerActivity } from './live';
import { windowNumber } from './preview';

const blender: ComputerTarget = {
  appId: 'macos:/Applications/Blender.app/Contents/MacOS/Blender',
  windowId: '41218:1796700000.5',
  pid: 4242,
  title: 'blender-scene.blend',
  scope: 'window',
};

afterEach(() => endComputerActivity());

describe('computer live activity', () => {
  test('names the window being driven and the last action', () => {
    noteComputerActivity({ sessionId: 'chat-1', target: blender, action: 'computer_click' }, 1_000);
    const snapshot = computerLiveSnapshot(1_000);
    expect(snapshot.active).toBe(true);
    expect(snapshot.sessionId).toBe('chat-1');
    expect(snapshot.target).toEqual(blender);
    expect(snapshot.action).toBe('computer_click');
  });

  test('goes quiet once nothing has happened for a while', () => {
    noteComputerActivity({ sessionId: 'chat-1', target: blender, action: 'computer_move' }, 1_000);
    expect(computerLiveSnapshot(1_000 + 20_001).active).toBe(false);
    // And stays quiet: the panel must not flicker back after it has ended.
    expect(computerLiveSnapshot(1_000 + 20_002).active).toBe(false);
  });

  test('an idle cursor carries over only within the same window', () => {
    noteComputerActivity(
      {
        sessionId: 'chat-1',
        target: blender,
        action: 'computer_click',
        cursor: { x: 0.5, y: 0.25 },
      },
      1_000,
    );
    noteComputerActivity({ sessionId: 'chat-1', target: blender, action: 'computer_key' }, 2_000);
    expect(computerLiveSnapshot(2_000).cursor).toEqual({ x: 0.5, y: 0.25 });
    noteComputerActivity(
      { sessionId: 'chat-1', target: { ...blender, windowId: '99:1' }, action: 'computer_key' },
      3_000,
    );
    expect(computerLiveSnapshot(3_000).cursor).toBeUndefined();
  });

  test('Stop ends the preview, not just the pending request', () => {
    noteComputerActivity({ sessionId: 'chat-1', target: blender, action: 'computer_click' }, 1_000);
    stopComputerUse('Computer use stopped by the user');
    expect(computerLiveSnapshot(1_000).active).toBe(false);
  });
});

describe('preview capture target', () => {
  test('uses the window number, never a whole display', () => {
    expect(windowNumber(blender)).toBe(41218);
    expect(windowNumber({ ...blender, windowId: 'ax:1:2:0:10:20:30:40' })).toBeUndefined();
    expect(windowNumber({ ...blender, scope: 'desktop', windowId: 'display:1' })).toBeUndefined();
  });
});
