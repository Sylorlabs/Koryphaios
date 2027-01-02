import { chatMediaKind, chatMediaMimeType, chatTextMimeType, MAX_CHAT_MEDIA_BYTES } from '@koryphaios/shared';
import type { Provider, ProviderContentBlock, ProviderMessage } from './types';

/** Decode a base64 text attachment; returns null for binary/oversized data.
 *  Uses a fatal UTF-8 decoder so binary junk in a `.txt` is rejected rather
 *  than lossily garbled into the prompt. */
export function base64ToText(data: string, maxBytes = MAX_CHAT_MEDIA_BYTES): string | null {
  try {
    const bytes = Buffer.from(data, 'base64');
    if (bytes.length === 0 || bytes.length > maxBytes) return null;
    // Round-trip check rejects silently-mangled base64.
    if (bytes.toString('base64') !== data.replace(/\s/g, '')) return null;
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Cap on characters of one text attachment inlined into a prompt. A huge
 *  paste converted to a file must not blow up every provider turn; the
 *  attachment still exists in the chat, the model sees a bounded excerpt
 *  plus an explicit truncation marker. */
export const MAX_INLINE_TEXT_ATTACHMENT_CHARS = 100_000;

/** Sanitize an attachment name for use inside the `--- Attached text file`
 *  framing markers: strip newlines/control chars so a crafted name cannot
 *  forge an end-marker and break out of the frame. */
export function safeAttachmentDisplayName(name: string): string {
  const cleaned = name.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned || 'attachment';
}

export function attachmentInputBlocks(
  attachments: readonly { type: string; data: string; name: string; mimeType?: string }[] = [],
): ProviderContentBlock[] {
  return attachments.flatMap((attachment): ProviderContentBlock[] => {
    const mime = chatMediaMimeType(attachment.name, attachment.mimeType);
    const kind = attachment.type === 'image' ? 'image' : chatMediaKind(mime);
    if (kind === 'image') {
      return [{ type: 'image', imageData: attachment.data, imageMimeType: mime ?? 'image/png' }];
    }
    if (kind === 'audio' || kind === 'video') {
      return [{ type: kind, mediaData: attachment.data, mediaMimeType: mime }];
    }
    // Text-like files (pasted blocks, .md/.txt/.json uploads) reach the model
    // as ordinary text with a filename header — never silently dropped.
    const textMime = chatTextMimeType(attachment.name, attachment.mimeType);
    if (textMime) {
      const text = base64ToText(attachment.data);
      if (text !== null) {
        const displayName = safeAttachmentDisplayName(attachment.name);
        const truncated = text.length > MAX_INLINE_TEXT_ATTACHMENT_CHARS;
        const body = truncated
          ? `${text.slice(0, MAX_INLINE_TEXT_ATTACHMENT_CHARS)}\n[…truncated ${text.length - MAX_INLINE_TEXT_ATTACHMENT_CHARS} characters…]`
          : text;
        return [
          {
            type: 'text',
            text: `\n--- Attached text file: ${displayName} ---\n${body}\n--- End of ${displayName} ---`,
          },
        ];
      }
    }
    return [];
  });
}

/** Run before dispatch: an adapter must never silently flatten binary media. */
export function mediaInputAdmissionError(
  provider: Pick<Provider, 'name' | 'mediaInputKinds'>,
  messages: ReadonlyArray<Pick<ProviderMessage, 'content'>>,
): string | null {
  let totalBytes = 0;
  let hasMedia = false;
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type === 'image') {
        totalBytes += Math.ceil(((block.imageData?.length ?? 0) * 3) / 4);
        continue;
      }
      if (block.type !== 'audio' && block.type !== 'video') continue;
      hasMedia = true;
      if (!provider.mediaInputKinds?.includes(block.type)) {
        return `${provider.name}'s current integration cannot deliver ${block.type} input. Choose Google / AI Studio / Vertex AI with a Gemini model for audio or video analysis, or transcribe audio with Settings → Voice. The media was not sent.`;
      }
      if (!block.mediaData?.trim() || chatMediaKind(block.mediaMimeType) !== block.type) {
        return `The ${block.type} attachment is empty or has an invalid media type.`;
      }
      totalBytes += Math.ceil((block.mediaData.length * 3) / 4);
    }
  }
  return hasMedia && totalBytes > MAX_CHAT_MEDIA_BYTES
    ? 'Inline chat media exceeds 15 MB across this conversation. Use smaller clips or start a new chat.'
    : null;
}
