import { afterEach, describe, expect, test } from 'vitest';
import {
  createIndexedDbAttachmentStore,
  type StoredDraftAttachment,
} from './composer-draft-attachments';

/** Minimal IndexedDB mock enforcing real connection lifecycle rules:
 *  calling transaction() on a closed handle throws InvalidStateError, and
 *  readwrite transactions fire oncomplete asynchronously after requests. */
function installFakeIndexedDb() {
  const backing = new Map<string, unknown>();
  const handles: Array<{ close: () => void; forceClose: () => void }> = [];

  const factory = {
    open(_name: string, _version?: number) {
      let closed = false;
      const objectStoreNames = {
        contains: (name: string) => name === 'attachments',
      };
      const db = {
        objectStoreNames,
        onversionchange: null as (() => void) | null,
        onclose: null as (() => void) | null,
        createObjectStore: () => ({}),
        close() {
          closed = true;
        },
        transaction(_storeName: string, mode: IDBTransactionMode) {
          if (closed) {
            throw new DOMException(
              "Failed to execute 'transaction' on 'IDBDatabase': The database connection is closing.",
              'InvalidStateError',
            );
          }
          const tx = {
            oncomplete: null as (() => void) | null,
            onerror: null as (() => void) | null,
            onabort: null as (() => void) | null,
            error: null as DOMException | null,
            objectStore() {
              const schedule = <T>(work: () => T) => {
                const req = {
                  result: undefined as T,
                  error: null as DOMException | null,
                  onsuccess: null as (() => void) | null,
                  onerror: null as (() => void) | null,
                };
                queueMicrotask(() => {
                  try {
                    req.result = work();
                    req.onsuccess?.();
                    if (mode === 'readwrite') {
                      queueMicrotask(() => tx.oncomplete?.());
                    }
                  } catch (err) {
                    req.error = err as DOMException;
                    req.onerror?.();
                    tx.error = err as DOMException;
                    tx.onerror?.();
                  }
                });
                return req;
              };
              return {
                get: (key: string) => schedule(() => backing.get(key)),
                put: (value: unknown, key: string) =>
                  schedule(() => {
                    backing.set(key, structuredClone(value));
                    return key;
                  }),
                delete: (key: string) =>
                  schedule(() => {
                    backing.delete(key);
                    return undefined;
                  }),
              };
            },
          };
          return tx;
        },
      };

      handles.push({
        close: () => {
          closed = true;
        },
        forceClose: () => {
          closed = true;
          db.onclose?.();
        },
      });

      const openReq = {
        result: db,
        error: null as DOMException | null,
        onupgradeneeded: null as (() => void) | null,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onblocked: null as (() => void) | null,
      };
      queueMicrotask(() => {
        openReq.onupgradeneeded?.();
        openReq.onsuccess?.();
      });
      return openReq;
    },
  };

  const original = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  (globalThis as { indexedDB?: unknown }).indexedDB = factory;
  return {
    backing,
    handles,
    restore: () => {
      if (original === undefined) {
        delete (globalThis as { indexedDB?: unknown }).indexedDB;
      } else {
        (globalThis as { indexedDB?: IDBFactory }).indexedDB = original;
      }
    },
  };
}

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
});

describe('createIndexedDbAttachmentStore', () => {
  test('persists attachments across read -> write -> reload cycles without closing the handle', async () => {
    const env = installFakeIndexedDb();
    cleanup = env.restore;

    const store = createIndexedDbAttachmentStore();
    expect(store).not.toBeNull();
    if (!store) return;

    const image: StoredDraftAttachment = {
      type: 'image',
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      name: 'screenshot.png',
      mimeType: 'image/png',
    };

    // Initial mount reads empty, then user attaches an image and saves.
    expect(await store.read('session-1')).toEqual([]);
    expect(await store.write('session-1', [image])).toBe(true);
    expect(await store.read('session-1')).toEqual([image]);

    // Simulate app restart with a fresh store instance reading the same DB.
    const reloadedStore = createIndexedDbAttachmentStore();
    expect(await reloadedStore!.read('session-1')).toEqual([image]);
  });

  test('reopens transparently if the browser closes a cached handle', async () => {
    const env = installFakeIndexedDb();
    cleanup = env.restore;

    const store = createIndexedDbAttachmentStore()!;
    const file: StoredDraftAttachment = {
      type: 'file',
      data: 'ZGF0YQ==',
      name: 'notes.txt',
      mimeType: 'text/plain',
    };

    expect(await store.read('session-2')).toEqual([]);
    // Simulate silent connection close without firing onclose.
    env.handles[0]?.close();
    expect(await store.write('session-2', [file])).toBe(true);
    expect(await store.read('session-2')).toEqual([file]);
  });
});
