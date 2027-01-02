/** Chat media stays in the existing file attachment envelope for durable drafts/history. */
export const MAX_CHAT_MEDIA_BYTES = 15 * 1024 * 1024;

const MEDIA_MIME_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  flac: 'audio/flac',
};

export function chatMediaMimeType(name: string, mimeType?: string): string | undefined {
  const mime = mimeType?.split(';')[0].trim().toLowerCase();
  if (mime && /^(image|audio|video)\/[a-z0-9.+-]+$/.test(mime)) return mime;
  return MEDIA_MIME_TYPES[name.split('.').pop()?.toLowerCase() ?? ''];
}

export function chatMediaKind(mimeType?: string): 'image' | 'audio' | 'video' | undefined {
  const kind = mimeType?.split('/')[0];
  return kind === 'image' || kind === 'audio' || kind === 'video' ? kind : undefined;
}

const TEXT_MIME_BY_EXTENSION: Record<string, string> = {
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  json: 'application/json',
  csv: 'text/csv',
  log: 'text/plain',
  diff: 'text/plain',
  patch: 'text/plain',
};

/** Text-like file kinds that travel as decoded text content, not media. */
export function chatTextMimeType(name: string, mimeType?: string): string | undefined {
  const mime = mimeType?.split(';')[0].trim().toLowerCase();
  if (
    mime &&
    (mime.startsWith('text/') ||
      mime === 'application/json' ||
      mime.endsWith('+json') ||
      mime === 'application/xml' ||
      mime.endsWith('+xml'))
  ) {
    return mime;
  }
  return TEXT_MIME_BY_EXTENSION[name.split('.').pop()?.toLowerCase() ?? ''];
}

/** A pasted block longer than this becomes a detached text attachment instead
 *  of bloating the composer (ChatGPT-style). Tunable via localStorage. */
export const LARGE_PASTE_ATTACHMENT_CHARS = 6000;

export function largePasteThreshold(): number {
  try {
    const raw =
      typeof localStorage !== 'undefined' ? localStorage.getItem('kory.largePasteChars') : null;
    const parsed = raw ? Number.parseInt(raw, 10) : NaN;
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  } catch {
    /* storage unavailable */
  }
  return LARGE_PASTE_ATTACHMENT_CHARS;
}
