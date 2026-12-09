import { spawn } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ComputerTarget } from '@koryphaios/shared';
import { isMac } from '../runtime/platform';

const SCREENCAPTURE = '/usr/sbin/screencapture';
const SIPS = '/usr/bin/sips';
/** Capture itself paces the loop; this only keeps a fast window from spinning the disk. */
const MIN_FRAME_INTERVAL_MS = 40;
/** A Retina window is 4x the pixels the chat can show; downscaling cuts bytes ~4x. */
const DEFAULT_MAX_WIDTH = 1400;

/**
 * CGWindowNumber out of a discovered window id. CoreGraphics ids look like
 * `24518:1796700000.5`; Accessibility fallback ids start with `ax:` and name a
 * window the window server will not hand us pixels for.
 */
export function windowNumber(target: ComputerTarget): number | undefined {
  if (target.scope === 'desktop') return undefined;
  const match = /^(\d+):/.exec(target.windowId);
  if (!match) return undefined;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

export interface PreviewFrameSource {
  /** One JPEG of the target window, at native pixel resolution. */
  capture(): Promise<Buffer>;
  dispose(): Promise<void>;
}

/**
 * Reads pixels out of one window without touching input, focus or the window
 * server's own capture path. `screencapture -l` asks the window server for the
 * window's surface, so a window Koryphaios keeps off screen (headless work) is
 * still visible to the person watching in the chat, and nothing about the
 * person's desktop changes.
 */
export async function previewFrameSource(
  target: ComputerTarget,
  options: { now?: () => number; maxWidth?: number } = {},
): Promise<PreviewFrameSource> {
  if (!isMac()) throw new Error('Live preview is available on macOS only');
  const id = windowNumber(target);
  if (!id) throw new Error('This window has no capturable surface to preview');
  const directory = await mkdtemp(join(tmpdir(), 'kory-preview-'));
  await chmod(directory, 0o700);
  const file = join(directory, 'frame.jpg');
  const scaled = join(directory, 'scaled.jpg');
  const maxWidth = options.maxWidth ?? DEFAULT_MAX_WIDTH;
  const now = options.now ?? Date.now;
  let last = 0;
  let disposed = false;

  async function capture(): Promise<Buffer> {
    if (disposed) throw new Error('Preview stopped');
    const wait = MIN_FRAME_INTERVAL_MS - (now() - last);
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    last = now();
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        SCREENCAPTURE,
        ['-x', '-o', '-l', String(id), '-t', 'jpg', file],
        // The helper's output is not JSON here, but a child that inherits a pipe
        // nobody drains can stall the capture; nothing on stdout matters.
        { shell: false, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
      );
      let diagnostics = '';
      child.stderr.on('data', (chunk: Buffer) => {
        if (diagnostics.length < 512) diagnostics += chunk.toString('utf8').slice(0, 512);
      });
      child.on('error', () => reject(new Error('Screen capture is unavailable')));
      child.on('close', (code) => {
        if (code === 0) resolve();
        else
          reject(
            new Error(
              diagnostics.trim() ||
                'Window capture failed; Screen Recording consent is required for a live preview',
            ),
          );
      });
    });
    await scale(file, scaled, maxWidth);
    return readFile(maxWidth > 0 ? scaled : file);
  }

  /** Shrink in place. `-Z` never upscales, so a small window keeps its real size. */
  async function scale(from: string, to: string, width: number): Promise<void> {
    if (width <= 0) return;
    await new Promise<void>((resolve, reject) => {
      const child = spawn(SIPS, ['-Z', String(width), from, '--out', to], {
        shell: false,
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      });
      child.on('error', () => reject(new Error('Frame scaling is unavailable')));
      child.on('close', (code) =>
        code === 0 ? resolve() : reject(new Error('Frame scaling failed')),
      );
    });
  }

  return {
    capture,
    async dispose() {
      disposed = true;
      await rm(directory, { recursive: true, force: true });
    },
  };
}
