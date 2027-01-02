import { open, realpath, stat } from 'node:fs/promises';
import { basename, extname, resolve } from 'node:path';
import { isContainedBy } from '../runtime/platform';

const MAX_MARKDOWN_BYTES = 512 * 1024;
export class MarkdownPreviewError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Preview only a regular UTF-8 Markdown file in the chat's resolved checkout.
 * Never fall back to HOME, allowExternalPaths, or a different project. */
export async function readWorkspaceMarkdown(root: string, filePath: string) {
  if (
    !filePath ||
    filePath.includes('\0') ||
    !['.md', '.markdown'].includes(extname(filePath).toLowerCase())
  ) {
    throw new MarkdownPreviewError(400, 'Select a Markdown file.');
  }
  const canonicalRoot = await realpath(root);
  if (!(await stat(canonicalRoot)).isDirectory())
    throw new MarkdownPreviewError(404, 'Workspace unavailable.');
  const canonical = await realpath(resolve(canonicalRoot, filePath)).catch(() => null);
  if (!canonical || !isContainedBy(canonicalRoot, canonical)) {
    throw new MarkdownPreviewError(404, 'Markdown file is not in this workspace.');
  }
  if (
    !['.md', '.markdown'].includes(extname(canonical).toLowerCase()) ||
    !(await stat(canonical)).isFile()
  ) {
    throw new MarkdownPreviewError(404, 'Markdown file not found.');
  }
  const handle = await open(canonical, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new MarkdownPreviewError(404, 'Markdown file not found.');
    if (info.size > MAX_MARKDOWN_BYTES)
      throw new MarkdownPreviewError(413, 'Markdown preview exceeds 512 KiB.');
    const sample = Buffer.alloc(MAX_MARKDOWN_BYTES + 1);
    let length = 0;
    while (length < sample.length) {
      const { bytesRead } = await handle.read(sample, length, sample.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > MAX_MARKDOWN_BYTES)
      throw new MarkdownPreviewError(413, 'Markdown preview exceeds 512 KiB.');
    let content: string;
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(sample.subarray(0, length));
      if (content.includes('\0')) throw new Error('Binary data');
    } catch {
      throw new MarkdownPreviewError(415, 'Markdown preview requires UTF-8 text.');
    }
    return { name: basename(canonical), content };
  } finally {
    await handle.close();
  }
}
