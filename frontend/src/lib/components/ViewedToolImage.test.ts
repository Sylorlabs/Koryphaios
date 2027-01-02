import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { beforeEach, expect, it, vi } from 'vitest';
const api = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('$lib/api.svelte', () => ({ apiFetch: api.request }));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
import ViewedToolImage from './ViewedToolImage.svelte';
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal(
    'URL',
    Object.assign(URL, {
      createObjectURL: vi.fn(() => 'blob:exact-viewed-image'),
      revokeObjectURL: vi.fn(),
    }),
  );
});
it('loads a stored artifact with explicit session header and zooms the same blob', async () => {
  api.request.mockResolvedValue(new Response(new Blob(['bytes'], { type: 'image/png' })));
  const onZoom = vi.fn();
  const { unmount } = render(ViewedToolImage, {
    sessionId: 'child',
    archiveId: 'cx_1',
    name: 'shot.png',
    onZoom,
  });
  const img = await screen.findByRole('img', { name: 'Viewed image: shot.png' });
  expect(api.request).toHaveBeenCalledWith(
    '/api/sessions/child/context/cx_1/image',
    expect.objectContaining({ headers: { 'X-Koryphaios-Session': 'child' } }),
  );
  expect(img).toHaveAttribute('src', 'blob:exact-viewed-image');
  await fireEvent.load(img);
  await fireEvent.click(screen.getByRole('button', { name: 'Zoom viewed image shot.png' }));
  expect(onZoom).toHaveBeenCalledWith('blob:exact-viewed-image');
  unmount();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:exact-viewed-image');
});
it('shows a truthful error, retries only the same explicit artifact and never fetches a missing reference', async () => {
  api.request
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(new Blob(['bytes'], { type: 'image/png' })));
  const { unmount } = render(ViewedToolImage, {
    sessionId: 'child',
    archiveId: 'cx_2',
    name: 'shot.png',
  });
  expect(await screen.findByRole('alert')).toHaveTextContent('unavailable');
  await fireEvent.click(screen.getByRole('button', { name: 'Retry image' }));
  await screen.findByRole('img');
  expect(api.request).toHaveBeenCalledTimes(2);
  unmount();
  render(ViewedToolImage, { name: 'unknown' });
  expect(await screen.findByRole('alert')).toHaveTextContent('no saved image reference');
  expect(api.request).toHaveBeenCalledTimes(2);
});
