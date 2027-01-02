// view_image — lets agents look at image files with vision-capable models.
//
// The tool itself returns a small JSON descriptor (no base64 — archives stay
// tiny). The manager detects a successful view_image result and appends the
// actual image bytes to the conversation as an image content block, so the
// next provider turn can see it. The frontend renders the image inline in the
// chat feed via /api/workspace/raw.

import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, extname, isAbsolute, basename } from 'node:path';
import type { Tool, ToolContext, ToolCallInput, ToolCallOutput } from './registry';
import { validateFileToolPath } from './external-paths';
import { canonicalizePath, isContainedBy } from '../runtime/platform';

export const IMAGE_MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
};

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export interface ViewImageResult {
  path: string;
  mimeType: string;
  sizeBytes: number;
  note: string;
  /** Durable copy inside the workspace, set when `path` is an ephemeral file
   *  (e.g. a staged CLI attachment deleted when the turn ends). */
  previewPath?: string;
}

/** Copy an image that lives outside the workspace into a persistent project
 *  cache so the chat preview still loads after the turn's temp files are gone. */
function persistPreview(ctx: ToolContext, absPath: string): string | undefined {
  try {
    if (isContainedBy(canonicalizePath(ctx.workingDirectory), canonicalizePath(absPath))) {
      return undefined;
    }
    const bytes = readFileSync(absPath);
    const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 24);
    const dir = join(ctx.workingDirectory, '.koryphaios', 'view-image-cache');
    mkdirSync(dir, { recursive: true });
    const target = join(dir, `${hash}-${basename(absPath)}`);
    if (!existsSync(target)) copyFileSync(absPath, target);
    return target;
  } catch {
    return undefined; // Best-effort; the live path still works.
  }
}

export class ViewImageTool implements Tool {
  readonly name = 'view_image';
  readonly description =
    'Look at an image file (png/jpg/gif/webp/bmp/svg). The image is attached to the conversation ' +
    'so you can visually analyze it (screenshots, diagrams, UI mocks, charts) and it is shown to ' +
    'the user in the chat. Use this whenever you need to SEE an image rather than read text.';

  readonly inputSchema = {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute or relative path to the image file.' },
    },
    required: ['path'],
  };

  async run(ctx: ToolContext, call: ToolCallInput): Promise<ToolCallOutput> {
    const rel = String(call.input.path ?? '');
    const absPath = isAbsolute(rel) ? rel : join(ctx.workingDirectory, rel);
    const fail = (output: string): ToolCallOutput => ({
      callId: call.id,
      name: this.name,
      output,
      isError: true,
      durationMs: 0,
    });

    const access = validateFileToolPath(ctx, call, absPath);
    if (!access.allowed) return fail(`Error: Access denied. ${access.reason}`);
    if (!existsSync(absPath)) return fail(`Image not found: ${absPath}`);

    const mimeType = IMAGE_MIME_TYPES[extname(absPath).toLowerCase()];
    if (!mimeType) {
      return fail(
        `Not a supported image type: ${absPath} (supported: ${Object.keys(IMAGE_MIME_TYPES).join(', ')})`,
      );
    }
    const sizeBytes = statSync(absPath).size;
    if (sizeBytes > MAX_IMAGE_BYTES) {
      return fail(`Image too large (${Math.round(sizeBytes / 1024 / 1024)}MB > 10MB): ${absPath}`);
    }

    const previewPath = persistPreview(ctx, absPath);
    const result: ViewImageResult = {
      path: absPath,
      mimeType,
      sizeBytes,
      note: 'Image attached to the conversation as a vision input; also rendered in the chat.',
      ...(previewPath ? { previewPath } : {}),
    };
    return {
      callId: call.id,
      name: this.name,
      output: JSON.stringify(result),
      isError: false,
      durationMs: 0,
      // Bridge-driven CLIs (Antigravity, etc.) never see the manager's follow-up
      // image message, so the bytes must travel on the tool result itself as an
      // MCP image block. SVG is not an accepted vision payload.
      ...(mimeType === 'image/svg+xml'
        ? {}
        : { images: [{ mimeType, data: readFileSync(absPath).toString('base64') }] }),
    };
  }
}
