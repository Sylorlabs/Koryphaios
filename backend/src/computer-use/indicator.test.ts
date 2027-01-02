import { afterEach, describe, expect, it } from 'bun:test';
import { endComputerActivity, noteComputerActivity } from './live';
import {
  computerIndicatorContext,
  readComputerChatRequest,
  requestComputerChat,
  setComputerAccent,
} from './indicator';
afterEach(() => endComputerActivity());
describe('native computer use controls', () => {
  it('accepts only a theme RGB value', () => {
    expect(setComputerAccent('#Cc5A38')).toBe(true);
    for (const value of [null, {}, '#fff', '#ffffgg', 'red', '#ffffff;'])
      expect(setComputerAccent(value)).toBe(false);
    expect(computerIndicatorContext().accent).toBe('#Cc5A38');
  });
  it('selects the exact native owner even while a more recent browser task runs', () => {
    const now = Date.now();
    const target = { appId: 'example', windowId: 'window-1', pid: 42, title: 'Example' };
    noteComputerActivity({ sessionId: 'desktop-chat', target, action: 'computer_click' }, now - 10);
    noteComputerActivity(
      {
        sessionId: 'browser-chat',
        target: { ...target, appId: 'koryphaios.workspace-browser', scope: 'browser-tab' },
        action: 'computer_click',
      },
      now,
    );
    const before = readComputerChatRequest();
    requestComputerChat('', 'window-1');
    requestComputerChat('example', 'wrong');
    expect(readComputerChatRequest()).toEqual(before);
    requestComputerChat('example', 'window-1');
    expect(readComputerChatRequest()?.sessionId).toBe('desktop-chat');
  });
});
