import { chatMediaKind, chatMediaMimeType } from '@koryphaios/shared';

const textLimit = 512 * 1024;
const byteLimit = 4096;

export function fileMedia(file: File) {
  const mime = chatMediaMimeType(file.name, file.type);
  const kind = chatMediaKind(mime);
  if (!mime || !kind) return;
  const blob = mime === file.type ? file : file.slice(0, file.size, mime);
  return { kind, blob };
}

export interface FilePreview {
  format: 'Text' | 'Bytes';
  content: string;
  truncated: boolean;
}

/** Never interpret an arbitrary local HTML file as an application document.
 * Unknown formats still open as a bounded, read-only byte preview. */
export async function previewFile(file: File): Promise<FilePreview> {
  const sample = new Uint8Array(await file.slice(0, textLimit).arrayBuffer());
  try {
    const encoding =
      sample[0] === 0xff && sample[1] === 0xfe
        ? 'utf-16le'
        : sample[0] === 0xfe && sample[1] === 0xff
          ? 'utf-16be'
          : 'utf-8';
    const truncated = sample.length < file.size;
    const content = new TextDecoder(encoding, { fatal: true }).decode(sample, {
      stream: truncated,
    });
    if (!content.includes('\0')) return { format: 'Text', content, truncated };
  } catch {
    // Not Unicode text. Show the file's leading bytes instead.
  }
  const bytes = sample.subarray(0, byteLimit);
  const lines: string[] = [];
  for (let i = 0; i < bytes.length; i += 16) {
    const row = Array.from(bytes.subarray(i, i + 16));
    const hex = row.map((value) => value.toString(16).padStart(2, '0')).join(' ');
    const characters = row
      .map((value) => (value >= 32 && value < 127 ? String.fromCharCode(value) : '·'))
      .join('');
    lines.push(i.toString(16).padStart(6, '0') + '   ' + hex.padEnd(47) + '   ' + characters);
  }
  return { format: 'Bytes', content: lines.join('\n'), truncated: file.size > bytes.length };
}
