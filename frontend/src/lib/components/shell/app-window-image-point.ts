export type ImageBox = { left: number; top: number; width: number; height: number };
export type ImageSize = { width: number; height: number };

/** Map only inside the actual rendered image (object-fit: contain).
 * Right/bottom are exclusive; a point on a letterbox or invalid geometry has no
 * target. Use decoded dimensions, not the physical window header: capture may
 * be proportionally downscaled with integer rounding. */
export function appWindowImagePoint(
  point: { clientX: number; clientY: number },
  box: ImageBox,
  pixels: ImageSize,
): { x: number; y: number } | null {
  if (![point.clientX, point.clientY, box.left, box.top, box.width, box.height,
       pixels.width, pixels.height].every(Number.isFinite) ||
      box.width <= 0 || box.height <= 0 || pixels.width <= 0 || pixels.height <= 0)
    return null;
  const scale = Math.min(box.width / pixels.width, box.height / pixels.height);
  const width = pixels.width * scale;
  const height = pixels.height * scale;
  const left = box.left + (box.width - width) / 2;
  const top = box.top + (box.height - height) / 2;
  const right = left + width;
  const bottom = top + height;
  if (![left, top, right, bottom].every(Number.isFinite) ||
      point.clientX < left || point.clientX >= right ||
      point.clientY < top || point.clientY >= bottom) return null;
  const x = (point.clientX - left) / width;
  const y = (point.clientY - top) / height;
  return Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x < 1 && y >= 0 && y < 1
    ? { x, y } : null;
}
