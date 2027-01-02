import type { ToolCallOutput } from './tool-output';

export function withoutToolImages(result: ToolCallOutput): Omit<ToolCallOutput, 'images'> {
  const { images: _images, ...textResult } = result;
  return textResult;
}

/**
 * Images safe to send to the frontend for inline display in the chat.
 *
 * Tool images (view_image, screenshots, generated media) ARE the user's
 * content — the chat must show them, not a blank box. But raw base64 can be
 * tens of megabytes per image, so history/WS payloads carry a bounded live
 * preview only: at most 4 images, ≤3MB decoded each, ≤8MB total, and never
 * for errored results. Callers that emit durable history strip these again
 * (see `withoutToolImages`); the frontend falls back to a path/URL preview
 * for `view_image` results, which stay durable via `previewPath`.
 */
export function toolResultDisplayImages(
  result: Pick<ToolCallOutput, 'images' | 'isError'>,
): Array<{ mimeType: string; data: string }> {
  if (result.isError) return [];
  const images = validatedToolImages(result.images);
  let total = 0;
  const out: Array<{ mimeType: string; data: string }> = [];
  for (const image of images) {
    const bytes = Math.ceil((image.data.length * 3) / 4);
    if (bytes > 3_000_000 || total + bytes > 8_000_000) continue;
    total += bytes;
    out.push(image);
  }
  return out;
}

/** Bound model-visible tool images before admitting external/native payloads. */
export interface ToolImage {
  mimeType: string;
  data: string;
}
export function validatedToolImages(value: unknown): ToolImage[] {
  if (!Array.isArray(value)) return [];
  let total = 0;
  const images: ToolImage[] = [];
  for (const image of value.slice(0, 4)) {
    if (
      !image ||
      typeof image !== 'object' ||
      !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(image.mimeType) ||
      typeof image.data !== 'string' ||
      !image.data.length ||
      image.data.length > 14_000_000 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data)
    )
      continue;
    total += image.data.length;
    if (total > 20_000_000) break;
    images.push({ mimeType: image.mimeType, data: image.data });
  }
  return images;
}
