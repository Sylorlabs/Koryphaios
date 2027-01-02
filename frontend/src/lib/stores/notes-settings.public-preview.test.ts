// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { DEFAULT_NOTES_SETTINGS } from '@koryphaios/shared';

const apiFetch = vi.hoisted(() => vi.fn(async () => { throw new Error('No Notes settings API in the sample'); }));
vi.mock('$lib/api.svelte', () => ({ apiFetch }));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('$lib/demo.svelte', () => ({ isDemoMode: true }));
vi.mock('./project.svelte', () => ({ projectStore: { currentPath: '/demo/Northstar' } }));
vi.mock('./toast.svelte', () => ({ toastStore: { info: vi.fn(), error: vi.fn(), success: vi.fn() } }));

it('keeps deterministic enabled sample Notes settings and refuses backend settings changes', async () => {
  const key = 'koryphaios-notes-settings';
  const desktop = JSON.stringify({
    ...DEFAULT_NOTES_SETTINGS,
    enabled: false,
    defaultFolderPath: '/desktop-sentinel',
    graphPhysics: { gravity: 999, linkDistance: 999, chargeStrength: 999 },
  });
  localStorage.setItem(key, desktop);
  const read = vi.spyOn(Storage.prototype, 'getItem');
  const write = vi.spyOn(Storage.prototype, 'setItem');
  const remove = vi.spyOn(Storage.prototype, 'removeItem');

  try {
    vi.stubEnv('VITE_KORY_PUBLIC_PREVIEW', '1');
    vi.resetModules();
    const { notesStore } = await import('./notes.svelte');
    expect(notesStore.settings).toEqual(DEFAULT_NOTES_SETTINGS);
    expect(notesStore.settings.enabled).toBe(true);
    expect(notesStore.settings.defaultFolderPath).toBe('/');
    await notesStore.fetchSettings();
    expect(await notesStore.updateSettings({
      enabled: false,
      defaultFolderPath: '/sample-attempt',
      graphPhysics: { gravity: 9, linkDistance: 9, chargeStrength: 9 },
    })).toBe(false);
    expect(notesStore.settings).toEqual(DEFAULT_NOTES_SETTINGS);
    expect(notesStore.error).toBeNull();

    expect(apiFetch).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    expect(localStorage.getItem(key)).toBe(desktop);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    localStorage.removeItem(key);
  }
});
