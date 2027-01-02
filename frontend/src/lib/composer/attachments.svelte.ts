// Staged media for the composer: file-picker/drop reads, clipboard images
// (web + Tauri native), the 15 MB chat-media budget, the per-draft staleness
// guards, and the lightbox preview state.
//
// Text paste stays in CommandInput (it owns the textarea draft); everything
// that turns a File/Blob into a staged `ComposerAttachment` lives here.

import {
  chatMediaKind,
  chatMediaMimeType,
  chatTextMimeType,
  MAX_CHAT_MEDIA_BYTES,
} from '@koryphaios/shared';
import { toastStore } from '$lib/stores/toast.svelte';
import { blobBase64 } from './audio';

export type ComposerAttachment = {
  type: 'image' | 'file';
  data: string;
  name: string;
  mimeType?: string;
  /** App label for a window screenshot in the staged composer. */
  windowScreenshotLabel?: string;
};

export type ComposerAttachmentsDeps = {
  /** Chat a read was started for — a staged file is dropped if it changed. */
  sessionId: () => string | null;
  /** Draft scope key; combined with the session id for staleness checks. */
  draftKey: () => string;
  /** New reads are refused while the composer is disabled or mid-admission. */
  queueBlocked: () => boolean;
  /** An image-admission request is in flight (removal/paste stay inert). */
  admissionPending: () => boolean;
};

export function createComposerAttachments(deps: ComposerAttachmentsDeps) {
  let items = $state<ComposerAttachment[]>([]);
  let preview = $state<ComposerAttachment | null>(null);
  let previewTrigger: HTMLButtonElement | null = null;
  let isReadingClipboard = $state(false);
  let readQueue: Promise<unknown> = Promise.resolve();
  const pendingReads = new Set<Promise<unknown>>();
  let draftRevision = 0;

  $effect.pre(() => {
    deps.sessionId();
    deps.draftKey();
    return () => {
      draftRevision++;
      if (preview?.windowScreenshotLabel) {
        preview = null;
        previewTrigger = null;
      }
    };
  });

  function fitsMediaBudget(bytes: number): boolean {
    const existingBytes = items.reduce(
      (sum, attachment) => sum + Math.ceil((attachment.data.length * 3) / 4),
      0,
    );
    return existingBytes + bytes <= MAX_CHAT_MEDIA_BYTES;
  }

  async function addMediaFiles(files: File[]) {
    const sessionId = deps.sessionId();
    const draft = deps.draftKey();
    for (const file of files) {
      const mimeType = chatMediaMimeType(file.name, file.type);
      const kind = chatMediaKind(mimeType);
      const textMime = kind ? undefined : chatTextMimeType(file.name, file.type);
      if (!kind && !textMime) {
        toastStore.error(`Unsupported file: ${file.name}`);
        continue;
      }
      if (!file.size) {
        toastStore.error(`The file is empty: ${file.name}`);
        continue;
      }
      if (!fitsMediaBudget(file.size)) {
        toastStore.error('Chat attachments must total 15 MB or less. Choose a smaller file.');
        continue;
      }
      try {
        const data = await blobBase64(file);
        if (deps.sessionId() !== sessionId || deps.draftKey() !== draft) return;
        items = [
          ...items,
          textMime && !kind
            ? { type: 'file', data, name: file.name, mimeType: textMime }
            : { type: kind === 'image' ? 'image' : 'file', data, name: file.name, mimeType },
        ];
      } catch (error) {
        toastStore.error(error instanceof Error ? error.message : `Could not read ${file.name}`);
      }
    }
  }

  /** Stage raw text (a huge paste, or the selected composer text) as a text
   *  file attachment instead of bloating the draft. Distinct names keep
   *  repeated pastes from colliding in history rendering. */
  function addTextAttachment(text: string, baseName = 'pasted-text'): boolean {
    if (deps.queueBlocked() || !text) return false;
    const bytes = new TextEncoder().encode(text).length;
    if (!fitsMediaBudget(bytes)) {
      toastStore.error('Chat attachments must total 15 MB or less.');
      return false;
    }
    const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, '');
    let name = `${baseName}-${stamp}.txt`;
    let n = 2;
    while (items.some((item) => item.name === name)) {
      name = `${baseName}-${stamp}-${n++}.txt`;
    }
    const bytesArr = new TextEncoder().encode(text);
    let binary = '';
    for (let i = 0; i < bytesArr.length; i += 0x8000) {
      binary += String.fromCharCode(...bytesArr.subarray(i, i + 0x8000));
    }
    const data = btoa(binary);
    items = [...items, { type: 'file', data, name, mimeType: 'text/plain' }];
    return true;
  }

  /** Remove a text attachment and hand its contents back to the caller. */
  function takeTextAttachment(name: string): string | null {
    const index = items.findIndex((item) => item.name === name);
    if (index < 0) return null;
    const attachment = items[index];
    items = items.filter((_, i) => i !== index);
    try {
      const bytes = Uint8Array.from(atob(attachment.data), (c) => c.charCodeAt(0));
      return new TextDecoder().decode(bytes);
    } catch {
      return null;
    }
  }

  function enqueueRead<T>(read: () => Promise<T>): Promise<T> {
    const pending = readQueue.then(read).finally(() => pendingReads.delete(pending));
    readQueue = pending.catch(() => {});
    pendingReads.add(pending);
    return pending;
  }

  function queueMediaFiles(files: File[]) {
    if (deps.queueBlocked()) return;
    const sessionId = deps.sessionId();
    const draft = deps.draftKey();
    void enqueueRead(async () => {
      if (deps.sessionId() !== sessionId || deps.draftKey() !== draft) return;
      await addMediaFiles(files);
    });
  }

  /** Stage the image the user chose in the window preview. */
  function queueWindowScreenshot(blob: Blob, label: string): Promise<boolean> {
    if (deps.queueBlocked()) return Promise.resolve(false);
    const sessionId = deps.sessionId();
    const draft = deps.draftKey();
    const revision = draftRevision;
    const isCurrentDraft = () =>
      revision === draftRevision && deps.sessionId() === sessionId && deps.draftKey() === draft;
    const windowScreenshotLabel = label.trim().slice(0, 100) || 'Window';
    const slug = windowScreenshotLabel
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
    const baseName = slug ? `window-screenshot-${slug}` : 'window-screenshot';
    return enqueueRead(async () => {
      if (!isCurrentDraft()) return false;
      try {
        if (blob.type !== 'image/png' || !blob.size)
          throw new Error('Window capture did not return a PNG image.');
        if (!fitsMediaBudget(blob.size))
          throw new Error('Chat attachments must total 15 MB or less.');

        const data = await blobBase64(blob);
        if (!isCurrentDraft()) return false;
        if (!data) throw new Error('Could not read the window screenshot.');
        if (!fitsMediaBudget(blob.size))
          throw new Error('Chat attachments must total 15 MB or less.');

        let name = `${baseName}.png`;
        let suffix = 2;
        while (items.some((item) => item.name === name)) {
          name = `${baseName}-${suffix++}.png`;
        }
        items = [
          ...items,
          { type: 'image', data, name, mimeType: 'image/png', windowScreenshotLabel },
        ];
        return true;
      } catch (error) {
        if (isCurrentDraft()) {
          toastStore.error(
            error instanceof Error ? error.message : 'Could not attach the window screenshot.',
          );
        }
        return false;
      }
    });
  }

  function handleMediaDrop(event: DragEvent) {
    if (!event.dataTransfer?.files.length) return;
    event.preventDefault();
    queueMediaFiles(Array.from(event.dataTransfer.files));
  }

  /** Reads still in flight; `send` drains these so a slow clipboard read is
   *  never silently dropped from the outgoing message. */
  function pendingAttachmentReads(): Promise<unknown>[] {
    return [...pendingReads];
  }

  function removeAttachment(index: number) {
    if (deps.admissionPending()) return;
    if (preview === items[index]) {
      preview = null;
      previewTrigger = null;
    }
    items = items.filter((_, i) => i !== index);
  }

  function openPreview(attachment: ComposerAttachment, trigger: HTMLButtonElement) {
    previewTrigger = trigger;
    preview = attachment;
  }

  function closePreview() {
    preview = null;
    const trigger = previewTrigger;
    previewTrigger = null;
    requestAnimationFrame(() => trigger?.focus());
  }

  function imageExtension(mimeType: string): string {
    if (mimeType === 'image/jpeg') return 'jpg';
    if (mimeType === 'image/gif') return 'gif';
    if (mimeType === 'image/webp') return 'webp';
    if (mimeType === 'image/avif') return 'avif';
    return 'png';
  }

  function readClipboardBlob(blob: Blob, name?: string): Promise<ComposerAttachment> {
    const mimeType = blob.type.startsWith('image/') ? blob.type : 'image/png';
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(reader.error ?? new Error('Could not read clipboard image'));
      reader.onload = () => {
        const loaded = typeof reader.result === 'string' ? reader.result : '';
        const comma = loaded.indexOf(',');
        if (comma < 0 || comma === loaded.length - 1) {
          reject(new Error('Clipboard image was empty'));
          return;
        }
        resolve({
          type: 'image',
          data: loaded.slice(comma + 1),
          name: name || `clipboard-image.${imageExtension(mimeType)}`,
          mimeType,
        });
      };
      reader.readAsDataURL(blob);
    });
  }

  function addClipboardBlob(blob: Blob, name?: string): Promise<void> {
    let pending: Promise<void>;
    pending = readClipboardBlob(blob, name)
      .then((attachment) => {
        items = [...items, attachment];
      })
      .catch((error) => {
        toastStore.error(error instanceof Error ? error.message : 'Could not read clipboard image');
      })
      .finally(() => pendingReads.delete(pending));
    pendingReads.add(pending);
    return pending;
  }

  async function addTauriClipboardImage() {
    const { readImage } = await import('@tauri-apps/plugin-clipboard-manager');
    const image = await readImage();
    const [{ width, height }, rgba] = await Promise.all([image.size(), image.rgba()]);
    if (!width || !height || rgba.length !== width * height * 4) {
      throw new Error('Clipboard returned an invalid image');
    }

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not prepare clipboard image');
    context.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (encoded) =>
          encoded ? resolve(encoded) : reject(new Error('Could not encode clipboard image')),
        'image/png',
      );
    });
    await addClipboardBlob(blob, 'clipboard-image.png');
  }

  /** Force-paste image from OS clipboard (bypasses text). Used by the
   *  platform-correct Mod+Shift+V chord and the paste-image button. */
  async function pasteImageFromClipboard() {
    if (isReadingClipboard || deps.admissionPending()) return;
    isReadingClipboard = true;
    try {
      // Prefer the browser API when available. It preserves the original image format.
      try {
        if (navigator.clipboard?.read) {
          const clipboardItems = await navigator.clipboard.read();
          for (const item of clipboardItems) {
            const type = item.types.find((candidate) => candidate.startsWith('image/'));
            if (type) {
              await addClipboardBlob(await item.getType(type));
              return;
            }
          }
        }
      } catch (err: unknown) {
        console.debug(
          'Clipboard read blocked or unavailable:',
          err instanceof Error ? err.message : String(err),
        );
        // Browser clipboard access is commonly blocked in a webview; use the native API below.
      }

      // Native clipboard handles screenshots and images copied outside the webview.
      if (typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window) {
        try {
          await addTauriClipboardImage();
          return;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (
            !message.toLowerCase().includes('clipboard') &&
            !message.toLowerCase().includes('image')
          ) {
            toastStore.error(`Clipboard error: ${message}`);
            return;
          }
        }
      }

      toastStore.error('No image found in clipboard');
    } finally {
      isReadingClipboard = false;
    }
  }

  function clipboardImageFiles(data: DataTransfer | null): File[] {
    if (!data) return [];
    const files: File[] = [];
    const seen = new Set<File>();
    for (const item of Array.from(data.items ?? [])) {
      if (!item.type.startsWith('image/')) continue;
      const file = item.getAsFile();
      if (file && !seen.has(file)) {
        seen.add(file);
        files.push(file);
      }
    }
    // WebKitGTK can expose screenshot clipboard data only through files.
    for (const file of Array.from(data.files ?? [])) {
      if (file.type.startsWith('image/') && !seen.has(file)) {
        seen.add(file);
        files.push(file);
      }
    }
    return files;
  }

  return {
    get items() {
      return items;
    },
    set items(next: ComposerAttachment[]) {
      items = next;
    },
    get preview() {
      return preview;
    },
    get isReadingClipboard() {
      return isReadingClipboard;
    },
    queueMediaFiles,
    queueWindowScreenshot,
    handleMediaDrop,
    addTextAttachment,
    takeTextAttachment,
    pendingAttachmentReads,
    removeAttachment,
    openPreview,
    closePreview,
    imageExtension,
    addClipboardBlob,
    pasteImageFromClipboard,
    clipboardImageFiles,
  };
}

export type ComposerAttachments = ReturnType<typeof createComposerAttachments>;
