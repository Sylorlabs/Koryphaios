// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import {
  clearComposerDraft,
  draftAttachmentsAreExternal,
  loadComposerDraft,
  loadComposerDraftAttachments,
  resolveDraftAttachmentStore,
  saveComposerDraft,
  setDraftAttachmentStore,
} from './composer-drafts';
import {
  createIndexedDbAttachmentStore,
  type DraftAttachmentStore,
} from './composer-draft-attachments';

it('refuses all public draft recovery and attachment persistence without touching ambient data', async () => {
  // Synthetic sentinel in the same key as a fictional sample chat, including
  // the legacy inline-payload shape that would otherwise trigger migration.
  const key = 'koryphaios-composer-drafts-v1';
  const desktop = JSON.stringify({
    'pv-chart': {
      text: 'desktop sentinel',
      attachments: [{ type: 'image', name: 'sentinel.png', data: 'inert-private-sentinel' }],
      updatedAt: 1,
    },
  });
  localStorage.setItem(key, desktop);
  const originalIdb = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  const idbRead = vi.fn(() => { throw new Error('Public preview must not even inspect IndexedDB'); });
  const read = vi.spyOn(Storage.prototype, 'getItem');
  const write = vi.spyOn(Storage.prototype, 'setItem');
  const remove = vi.spyOn(Storage.prototype, 'removeItem');
  const fakeStore: DraftAttachmentStore = {
    external: true,
    read: vi.fn(async () => []),
    write: vi.fn(async () => true),
    remove: vi.fn(async () => {}),
  };

  try {
    Object.defineProperty(globalThis, 'indexedDB', { configurable: true, get: idbRead });
    // A cached payload store must be unreachable in preview too. Toggle only
    // the synthetic test build flag, never a real runtime query mode.
    vi.stubEnv('VITE_KORY_PUBLIC_PREVIEW', '0');
    setDraftAttachmentStore(fakeStore);
    expect(resolveDraftAttachmentStore()).toBe(fakeStore);
    vi.stubEnv('VITE_KORY_PUBLIC_PREVIEW', '1');

    expect(createIndexedDbAttachmentStore()).toBeNull();
    expect(resolveDraftAttachmentStore()).toBeNull();
    setDraftAttachmentStore(null);
    expect(resolveDraftAttachmentStore()).toBeNull();
    expect(draftAttachmentsAreExternal()).toBe(false);
    expect(loadComposerDraft('pv-chart')).toEqual({ text: '', attachments: [] });
    expect(loadComposerDraft('pv-chart', localStorage)).toEqual({ text: '', attachments: [] });
    expect(await loadComposerDraftAttachments('pv-chart', localStorage)).toEqual([]);
    expect(await saveComposerDraft('pv-chart', 'sample text', [
      { type: 'file', name: 'inert.txt', data: 'inert sample' },
    ], localStorage)).toBe(false);
    expect(await saveComposerDraft('pv-chart', '', [])).toBe(false);
    clearComposerDraft('pv-chart');
    clearComposerDraft('pv-chart', localStorage);

    expect(idbRead).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(fakeStore.read).not.toHaveBeenCalled();
    expect(fakeStore.write).not.toHaveBeenCalled();
    expect(fakeStore.remove).not.toHaveBeenCalled();
    // The public setter must not even replace the preexisting fixture store.
    vi.stubEnv('VITE_KORY_PUBLIC_PREVIEW', '0');
    expect(resolveDraftAttachmentStore()).toBe(fakeStore);
    vi.restoreAllMocks();
    expect(localStorage.getItem(key)).toBe(desktop);
  } finally {
    vi.restoreAllMocks();
    vi.stubEnv('VITE_KORY_PUBLIC_PREVIEW', '0');
    setDraftAttachmentStore(null);
    vi.unstubAllEnvs();
    if (originalIdb) Object.defineProperty(globalThis, 'indexedDB', originalIdb);
    else Reflect.deleteProperty(globalThis, 'indexedDB');
    localStorage.removeItem(key);
  }
});
