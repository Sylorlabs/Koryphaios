import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
const { apiFetch, copyText } = vi.hoisted(() => ({ apiFetch: vi.fn(), copyText: vi.fn() }));
vi.mock('$lib/api.svelte', () => ({
  apiFetch,
  parseJsonResponse: (response: Response) => response.json(),
}));
vi.mock('$lib/utils/clipboard', () => ({ copyText }));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => 'http://localhost:3333' + path }));
vi.mock('$lib/stores/sessions.svelte', () => ({ sessionStore: { activeSessionId: 'chat-1' } }));
import ComputerBrowserPair from './ComputerBrowserPair.svelte';

afterEach(cleanup);
it('copies a private local pairing link without rendering its code', async () => {
  apiFetch.mockResolvedValueOnce(Response.json({ ok: true, data: { code: 'mock-pairing-code' } }));
  render(ComputerBrowserPair);
  await fireEvent.click(screen.getByRole('button', { name: 'Copy pairing link' }));
  await waitFor(() =>
    expect(copyText).toHaveBeenCalledWith(
      'http://127.0.0.1:3333/api/v1/computer-use/browser/connect#mock-pairing-code',
    ),
  );
  expect(apiFetch).toHaveBeenCalledWith(
    'http://localhost:3333/api/v1/computer-use/browser/pair',
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ sessionId: 'chat-1' }) }),
  );
  expect(document.body.textContent).not.toContain('mock-pairing-code');
});
