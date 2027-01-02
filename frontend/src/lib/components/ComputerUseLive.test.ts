import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('$lib/api.svelte', () => ({
  apiFetch,
  parseJsonResponse: (response: Response) => response.json(),
}));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('$lib/stores/sessions.svelte', () => ({
  sessionStore: { activeSessionId: 'chat-1', openSession: vi.fn() },
}));

import ComputerUseIndicator from './ComputerUseIndicator.svelte';
import { sessionStore } from '$lib/stores/sessions.svelte';
import ComputerUseLive from './ComputerUseLive.svelte';
import { computerUseLive } from '$lib/stores/computer-use-live.svelte';

const blender = {
  appId: 'macos:/Applications/Blender.app/Contents/MacOS/Blender',
  windowId: '41218:1796700000.5',
  pid: 4242,
  title: 'blender-scene.blend',
  scope: 'window' as const,
};
const idle = () =>
  new Response(JSON.stringify({ ok: true, data: { active: false } }), { status: 200 });

beforeEach(() => {
  apiFetch.mockReset();
  apiFetch.mockResolvedValue(idle());
  computerUseLive.active = true;
  computerUseLive.sessionId = 'chat-1';
  computerUseLive.target = blender;
  computerUseLive.action = 'computer_click';
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  computerUseLive.active = false;
  computerUseLive.sessionId = '';
  computerUseLive.target = null;
  computerUseLive.stopping = false;
});

describe('the chat computer-use panel', () => {
  it('says who is using computer use, on which window, and offers Stop', () => {
    render(ComputerUseLive);
    expect(screen.getByText('being used')).toBeTruthy();
    expect(screen.getByText(/by Koryphaios for blender-scene\.blend/)).toBeTruthy();
    expect(screen.getByText(/window 41218/)).toBeTruthy();
    expect(screen.getByText(/Window-scoped preview/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Stop computer use' })).toBeTruthy();
    expect(screen.getByLabelText('Live view of the window Koryphaios is using')).toBeTruthy();
  });

  it('never shows another chat’s computer use', () => {
    computerUseLive.sessionId = 'chat-2';
    render(ComputerUseLive);
    expect(screen.queryByRole('button', { name: 'Stop computer use' })).toBeNull();
  });

  it('stops computer use from the chat in one click', async () => {
    apiFetch.mockResolvedValue(
      new Response(JSON.stringify({ ok: true, data: {} }), { status: 200 }),
    );
    render(ComputerUseLive);
    await fireEvent.click(screen.getByRole('button', { name: 'Stop computer use' }));
    await waitFor(() =>
      expect(apiFetch).toHaveBeenCalledWith('/api/v1/computer-use/stop-session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId: 'chat-1' }),
      }),
    );
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Stop computer use' })).toBeNull(),
    );
  });
});

describe('the workspace browser indicator', () => {
  it('opens a native request only once across repeated polls', async () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    apiFetch.mockImplementation(async () =>
      Response.json({
        ok: true,
        data: {
          active: false,
          openChat: { sessionId: 'native-owner', requestedAt: 4321 },
        },
      }),
    );
    await computerUseLive.refresh();
    await computerUseLive.refresh();
    expect(sessionStore.openSession).toHaveBeenCalledTimes(1);
    expect(sessionStore.openSession).toHaveBeenCalledWith('native-owner');
  });

  const activity = (sessionId: string, windowId: string) => ({
    sessionId,
    action: 'computer_click',
    updatedAt: 100,
    target: {
      appId: 'koryphaios.workspace-browser',
      windowId,
      scope: 'browser-tab',
      title: 'Example',
    },
  });

  it('keeps the exact tab and owner paired across chats and leaves unrelated tabs alone', async () => {
    const activities = [activity('chat-1', 'one'), activity('chat-2', 'two')];
    apiFetch.mockResolvedValueOnce(Response.json({ ok: true, data: { active: true, activities } }));
    await computerUseLive.refresh();
    const view = render(ComputerUseIndicator, { tabId: 'other' });
    expect(screen.queryByRole('status')).toBeNull();
    await view.rerender({ tabId: 'two' });
    expect(screen.getByRole('status').textContent).toContain(
      'Koryphaios is working in this window',
    );
    await fireEvent.click(screen.getByRole('button', { name: 'Open chat' }));
    expect(sessionStore.openSession).toHaveBeenCalledWith('chat-2');
    apiFetch.mockResolvedValueOnce(Response.json({ ok: false }, { status: 500 }));
    await fireEvent.click(screen.getByRole('button', { name: 'Stop computer use' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    apiFetch.mockResolvedValueOnce(Response.json({ ok: true }));
    await fireEvent.click(screen.getByRole('button', { name: 'Stop computer use' }));
    expect(apiFetch).toHaveBeenLastCalledWith(
      '/api/v1/computer-use/stop-session',
      expect.objectContaining({ body: JSON.stringify({ sessionId: 'chat-2' }) }),
    );
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
    expect(computerUseLive.browserOwner('one')).toBe('chat-1');
  });

  it('never requests a native video stream for a browser tab', async () => {
    apiFetch.mockResolvedValueOnce(
      Response.json({ ok: true, data: { active: true, activities: [activity('chat-1', 'one')] } }),
    );
    await computerUseLive.refresh();
    render(ComputerUseLive);
    expect(screen.getByText(/Built-in browser/)).toBeTruthy();
    expect(screen.queryByLabelText('Live view of the window Koryphaios is using')).toBeNull();
    expect(apiFetch).toHaveBeenCalledTimes(1);
  });
});
