import { render, screen, waitFor, fireEvent } from '@testing-library/svelte';
import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('$lib/api.svelte', () => ({ apiFetch: mocks.apiFetch }));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('$lib/stores/toast.svelte', () => ({
  toastStore: { success: vi.fn(), info: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));
import VideoSettings from './VideoSettings.svelte';
beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  localStorage.clear();
});
it('does not offer arbitrary video model IDs or generate when no supported transport model is available', async () => {
  mocks.apiFetch.mockImplementation((url: string) => {
    if (url === '/api/video/providers')
      return Promise.resolve(
        Response.json({
          ok: true,
          data: [{ provider: 'luma', label: 'Luma', configured: true, models: [] }],
          unconnected: [],
        }),
      );
    if (url === '/api/video/history?limit=12')
      return Promise.resolve(Response.json({ ok: true, data: [] }));
    throw new Error('Unexpected generation request: ' + url);
  });
  const { container } = render(VideoSettings);
  await waitFor(() => expect(screen.getByText('No supported video model')).toBeTruthy());
  const prompt = container.querySelector('textarea');
  if (prompt) await fireEvent.input(prompt, { target: { value: 'A silent blue frame' } });
  expect(
    (screen.getByRole('button', { name: 'Generate video' }) as HTMLButtonElement).disabled,
  ).toBe(true);
  expect(screen.queryByText('Use another model')).toBeNull();
  expect(mocks.apiFetch.mock.calls.some(([url]) => url === '/api/video/generate')).toBe(false);
});
