// @vitest-environment jsdom
import { cleanup, render, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import DesktopBackdrop from './DesktopBackdrop.svelte';
import { apiFetch } from '$lib/api.svelte';
vi.mock('$lib/api.svelte', () => ({ apiFetch: vi.fn() }));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.mocked(apiFetch).mockReset();
  vi.unstubAllGlobals();
});

it('renders configurable glyphs as text, respects reduced motion and cleans up media listeners', () => {
  const removeEventListener = vi.fn();
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener,
  }));
  const { container, unmount } = render(DesktopBackdrop, {
    background: { kind: 'aquarium', count: 4, glyphs: ['<img>'] },
  });
  expect(container.querySelector('.backdrop.paused')).toBeTruthy();
  expect(container.querySelectorAll('.swim')).toHaveLength(4);
  expect(container.querySelector('img')).toBeNull();
  expect(container.querySelector('.swim')?.textContent).toBe('<img>');
  unmount();
  expect(removeEventListener).toHaveBeenCalled();
});

it('fetches only local gallery bytes, mutes playback and releases the blob on replacement', async () => {
  const id = crypto.randomUUID();
  const release = vi.fn();
  vi.stubGlobal(
    'URL',
    Object.assign(class extends URL {}, {
      createObjectURL: () => 'blob:gallery',
      revokeObjectURL: release,
    }),
  );
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.mocked(apiFetch).mockResolvedValueOnce(
    new Response('fixture', { headers: { 'Content-Type': 'video/mp4' } }),
  );
  const { container, rerender } = render(DesktopBackdrop, {
    background: { kind: 'video', historyId: id },
  });
  await waitFor(() => expect(container.querySelector('video')?.muted).toBe(true));
  expect(apiFetch).toHaveBeenCalledWith(
    '/api/desktop-ui/video/' + id,
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  await rerender({ background: { kind: 'stars' } });
  expect(container.querySelector('video')).toBeNull();
  expect(release).toHaveBeenCalledWith('blob:gallery');
});

it('renders three bounded local SVG scenes, distinct and static for reduced motion', async () => {
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const { container, rerender } = render(DesktopBackdrop, { background: { kind: 'aurora' } });
  const signatures = new Set<string>();
  for (const kind of ['aurora', 'orbital', 'tidal'] as const) {
    await rerender({ background: { kind } });
    const scene = container.querySelector('svg[data-scene="' + kind + '"]');
    expect(scene).toBeTruthy();
    expect(scene?.getAttribute('aria-hidden')).toBe('true');
    expect(container.querySelector('.backdrop.paused')).toBeTruthy();
    expect(container.querySelectorAll('.particle')).toHaveLength(0);
    expect(container.querySelectorAll('svg path,svg circle,svg ellipse').length).toBeLessThan(30);
    expect(scene?.querySelector('image,foreignObject,script,filter')).toBeNull();
    signatures.add(scene!.innerHTML);
  }
  expect(signatures.size).toBe(3);
  expect(apiFetch).not.toHaveBeenCalled();
});
