// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import { afterEach, expect, it, vi } from 'vitest';
import DesktopCustomizationSettings from './DesktopCustomizationSettings.svelte';
import { desktopCustomization } from '$lib/stores/desktop-customization.svelte';
import { apiFetch } from '$lib/api.svelte';
import type { DesktopCustomization } from '@koryphaios/shared';

vi.mock('$lib/api.svelte', () => ({ apiFetch: vi.fn() }));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  desktopCustomization.apply({ revision: desktopCustomization.state.revision + 1, current: {} });
});

const selectGallery = async () => {
  await fireEvent.click(screen.getByRole('combobox', { name: 'Preview chat background' }));
  await fireEvent.click(await screen.findByRole('option', { name: /^Video from gallery/ }));
};

it('previews a local gallery selection and resets only the selected section', async () => {
  const revision = desktopCustomization.state.revision + 1;
  desktopCustomization.apply({ revision, current: { composer: { radius: 18 } } });
  const id = crypto.randomUUID();
  const background = { kind: 'video', historyId: id };
  const edits: unknown[] = [];
  vi.mocked(apiFetch).mockImplementation(async (url, init) => {
    if (String(url).startsWith('/api/video/history?')) {
      return Response.json({
        data: [{ id, ts: Date.now(), resolution: '720p', prompt: 'private text' }],
      });
    }
    if (String(url).startsWith('/api/desktop-ui/video/')) return new Response('', { status: 404 });
    const body = JSON.parse(String(init?.body));
    edits.push(body);
    const current = edits.length === 1 ? { composer: { radius: 18 }, background } : { background };
    return Response.json({
      ok: true,
      data: { customization: { revision: body.revision + 1, current } },
    });
  });
  render(DesktopCustomizationSettings);
  await selectGallery();
  expect(await screen.findByRole('combobox', { name: 'Gallery video' })).toHaveTextContent('720p');
  expect(screen.queryByText('private text')).toBeNull();
  expect(edits).toHaveLength(0);
  await fireEvent.click(screen.getByRole('button', { name: 'Apply background' }));
  await waitFor(() => expect(desktopCustomization.current.background).toEqual(background));
  await fireEvent.click(screen.getByText(/View active overrides/));
  await fireEvent.click(screen.getByRole('button', { name: 'Reset Composer' }));
  await waitFor(() => expect(desktopCustomization.current).toEqual({ background }));
  expect(edits).toEqual([
    { action: 'apply', revision, patch: { background } },
    { action: 'apply', revision: revision + 1, patch: { composer: null } },
  ]);
});

it('an empty gallery cannot clear an existing background', async () => {
  vi.mocked(apiFetch).mockResolvedValueOnce(Response.json({ data: [] }));
  render(DesktopCustomizationSettings);
  await selectGallery();
  expect(await screen.findByText('Your video gallery is empty.')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Apply background' })).toBeDisabled();
});

it('keeps the active preset selected on apply, reopen, undo, and default clear', async () => {
  let revision = desktopCustomization.state.revision + 1;
  let current: DesktopCustomization = { background: { kind: 'stars', opacity: 0.19 } };
  let previous: DesktopCustomization = {};
  desktopCustomization.apply({ revision, current });
  const edits: unknown[] = [];
  vi.mocked(apiFetch).mockImplementation(async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    edits.push(body);
    expect(body.revision).toBe(revision);
    if (body.action === 'undo') [current, previous] = [previous, current];
    else {
      previous = current;
      current = body.patch.background ? { background: body.patch.background } : {};
    }
    return Response.json({
      ok: true,
      data: { customization: { revision: ++revision, current, previous } },
    });
  });
  const picker = () => screen.getByRole('combobox', { name: 'Preview chat background' });
  const apply = () => screen.getByRole('button', { name: 'Apply background' });
  const choose = async (name: string) => {
    await fireEvent.click(picker());
    await fireEvent.click(await screen.findByRole('option', { name: new RegExp('^' + name) }));
  };
  let opened = render(DesktopCustomizationSettings);
  expect(picker()).toHaveTextContent('Stars');
  expect(apply()).toBeDisabled();
  for (const [label, kind] of [
    ['Aurora veil', 'aurora'],
    ['Orbital atlas', 'orbital'],
    ['Tidal contours', 'tidal'],
  ]) {
    await choose(label);
    expect(picker()).toHaveTextContent(label);
    expect(apply()).toBeEnabled();
    await fireEvent.click(apply());
    await waitFor(() => expect(desktopCustomization.current.background).toEqual({ kind }));
    expect(picker()).toHaveTextContent(label);
    expect(apply()).toBeDisabled();
    opened.unmount();
    opened = render(DesktopCustomizationSettings);
    expect(picker()).toHaveTextContent(label);
  }
  await choose('Default background');
  expect(opened.container.querySelector('.backdrop')).toBeNull();
  await fireEvent.click(apply());
  await waitFor(() => expect(desktopCustomization.current.background).toBeUndefined());
  expect(picker()).toHaveTextContent('Default background');
  await fireEvent.click(screen.getByRole('button', { name: 'Undo last change' }));
  await waitFor(() => expect(picker()).toHaveTextContent('Tidal contours'));
  expect(edits).toHaveLength(5);
});

it('follows late authoritative hydration without showing or applying a default draft', async () => {
  const opened = render(DesktopCustomizationSettings);
  expect(screen.getByRole('combobox', { name: 'Preview chat background' })).toHaveTextContent(
    'Default background',
  );
  desktopCustomization.apply({
    revision: desktopCustomization.state.revision + 1,
    current: { background: { kind: 'orbital', color: '#1144aa', speed: 0.6 } },
  });
  await waitFor(() =>
    expect(screen.getByRole('combobox', { name: 'Preview chat background' })).toHaveTextContent(
      'Orbital atlas',
    ),
  );
  expect(opened.container.querySelector('[data-scene="orbital"]')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Apply background' })).toBeDisabled();
  expect(apiFetch).not.toHaveBeenCalled();
});
