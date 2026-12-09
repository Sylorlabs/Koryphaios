import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { apiFetch } = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('$lib/api.svelte', () => ({
  apiFetch,
  parseJsonResponse: (response: Response) => response.json(),
}));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('$lib/stores/sessions.svelte', () => ({ sessionStore: { activeSessionId: 'chat-1' } }));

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
      expect(apiFetch).toHaveBeenCalledWith('/api/v1/computer-use/stop', { method: 'POST' }),
    );
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Stop computer use' })).toBeNull(),
    );
  });
});
