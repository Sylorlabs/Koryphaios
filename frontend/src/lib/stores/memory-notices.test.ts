import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock('$lib/api.svelte', () => ({ apiFetch: mocks.apiFetch }));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));

import { showMemoryNotices } from './memory-notices';
import { toastStore } from './toast.svelte';

beforeEach(() => {
  mocks.apiFetch.mockReset();
});
afterEach(() => toastStore.clear());

const notice = {
  id: 'abc',
  kind: 'ui',
  action: 'save',
  text: 'For UI work I prefer restrained formatting',
};

it('dismissal never writes an ambiguous suggestion', () => {
  showMemoryNotices('original', [{ ...notice, id: 'dismissed' }]);
  const toast = toastStore.toasts[0];
  expect(toast.message).toContain('UI and frontend');
  expect(toast.action?.label).toBe('Save');
  toastStore.dismiss(toast.id);
  expect(mocks.apiFetch).not.toHaveBeenCalled();
});

it('offers Undo after confirmation and pins both actions to the original chat', async () => {
  mocks.apiFetch
    .mockResolvedValueOnce(
      Response.json({ ok: true, data: [{ ...notice, id: 'def', action: 'undo' }] }),
    )
    .mockResolvedValueOnce(Response.json({ ok: true, data: [] }));
  showMemoryNotices('original', [notice]);
  showMemoryNotices('original', [notice]);
  expect(toastStore.toasts).toHaveLength(1);
  toastStore.runAction(toastStore.toasts[0].id);
  await vi.waitFor(() => expect(toastStore.toasts[0]?.action?.label).toBe('Undo'));
  expect(toastStore.toasts[0].message).toContain(notice.text);
  expect(toastStore.runLatestUndo()).toBe(true);
  await vi.waitFor(() => expect(toastStore.toasts[0]?.message).toBe('Memory removed.'));
  expect(mocks.apiFetch).toHaveBeenCalledTimes(2);
  for (const [index, action, id] of [
    [0, 'save', 'abc'],
    [1, 'undo', 'def'],
  ] as const) {
    const [path, init] = mocks.apiFetch.mock.calls[index];
    expect(path).toBe('/api/memory/notice');
    expect(init.headers['X-Koryphaios-Session']).toBe('original');
    expect(JSON.parse(init.body)).toEqual({ id, action });
  }
});

it('reports stale undo and ignores malformed receipts', async () => {
  mocks.apiFetch.mockResolvedValueOnce(Response.json({ ok: false }, { status: 409 }));
  showMemoryNotices('original', [
    null,
    { ...notice, kind: 'constructor' },
    { ...notice, action: 'delete' },
  ]);
  expect(toastStore.toasts).toHaveLength(0);
  showMemoryNotices('original', [{ ...notice, action: 'undo', kind: 'preference' }]);
  expect(toastStore.toasts[0].message).toContain('Universal preferences');
  toastStore.runLatestUndo();
  await vi.waitFor(() => expect(toastStore.toasts[0]?.type).toBe('error'));
});

it('shows both preferences, leaves dismissal inert and restores only via Undo', async () => {
  const proposal = {
    id: 'change',
    kind: 'preference',
    action: 'replace',
    previous: 'I like emojis',
    text: 'Avoid emojis',
  };
  showMemoryNotices('original', [
    { ...proposal, previous: undefined },
    { ...proposal, kind: 'rule' },
  ]);
  expect(toastStore.toasts).toHaveLength(0);
  showMemoryNotices('original', [{ ...proposal, id: 'skip' }]);
  const toast = toastStore.toasts[0];
  expect(toast.message).toContain(proposal.previous);
  expect(toast.message).toContain(proposal.text);
  expect(toast.action?.label).toBe('Replace');
  toastStore.dismiss(toast.id);
  expect(mocks.apiFetch).not.toHaveBeenCalled();

  mocks.apiFetch
    .mockResolvedValueOnce(
      Response.json({ ok: true, data: [{ ...proposal, id: 'restore', action: 'undo' }] }),
    )
    .mockResolvedValueOnce(Response.json({ ok: true, data: [] }));
  showMemoryNotices('original', [proposal]);
  toastStore.runAction(toastStore.toasts[0].id);
  await vi.waitFor(() => expect(toastStore.toasts[0]?.action?.label).toBe('Undo'));
  expect(JSON.parse(mocks.apiFetch.mock.calls[0][1].body)).toEqual({
    id: 'change',
    action: 'replace',
  });
  toastStore.runLatestUndo();
  await vi.waitFor(() =>
    expect(toastStore.toasts[0]?.message).toBe('Previous preference restored.'),
  );
  expect(JSON.parse(mocks.apiFetch.mock.calls[1][1].body)).toEqual({
    id: 'restore',
    action: 'undo',
  });
});
