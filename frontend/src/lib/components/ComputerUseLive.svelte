<script lang="ts">
  import type { ComputerTarget } from '@koryphaios/shared';
  import { computerUseLive } from '$lib/stores/computer-use-live.svelte';
  import { apiFetch } from '$lib/api.svelte';
  import { apiUrl } from '$lib/utils/api-url';

  /**
   * The chat's view of computer use while it is happening: the window being
   * driven, a low-latency preview of it, Koryphaios' own cursor drawn over that
   * preview, and one Stop control. Nothing here is painted on the person's
   * desktop — the frame only lives inside the chat — and the preview is
   * read-only, so watching cannot change what the agent is doing.
   */

  let canvas: HTMLCanvasElement | undefined = $state();
  let connected = $state(false);
  let problem = $state('');

  const visible = $derived(computerUseLive.visible);
  const target = $derived(computerUseLive.target);
  const appLabel = $derived.by(() => {
    const current = target;
    if (!current) return 'this window';
    const name = current.appId.split('/').filter(Boolean).pop() ?? current.appId;
    return current.title.trim() ? `${current.title}` : name;
  });
  const windowLabel = $derived((target?.windowId ?? '').split(':')[0] || 'window');
  const actionLabel = $derived(
    (computerUseLive.action || '').replace(/^computer_/, '').replace(/_/g, ' '),
  );

  const browserTab = $derived(target?.scope === 'browser-tab');

  $effect(() => {
    if (!visible || browserTab || !target || !canvas) {
      connected = false;
      return;
    }
    const controller = new AbortController();
    problem = '';
    void stream(canvas, target, controller.signal);
    return () => {
      controller.abort();
      connected = false;
    };
  });

  async function stream(
    element: HTMLCanvasElement,
    scope: ComputerTarget,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      const query = `?appId=${encodeURIComponent(scope.appId)}&windowId=${encodeURIComponent(
        scope.windowId,
      )}&sessionId=${encodeURIComponent(computerUseLive.sessionId)}`;
      // Long timeout: this response stays open for as long as computer use lasts.
      const response = await apiFetch(
        apiUrl(`/api/v1/computer-use/live${query}`),
        { signal },
        3_600_000,
      );
      if (!response.ok || !response.body) throw new Error('The live preview is unavailable');
      connected = true;
      await pump(response.body, element, signal);
    } catch (error) {
      if (signal.aborted) return;
      connected = false;
      problem =
        error instanceof Error && error.name !== 'AbortError'
          ? error.message
          : 'The live preview is unavailable';
    }
  }

  /** multipart/x-mixed-replace, one JPEG per part, with the cursor header on its own frame. */
  async function pump(
    body: ReadableStream<Uint8Array>,
    element: HTMLCanvasElement,
    signal: AbortSignal,
  ): Promise<void> {
    const reader = body.getReader();
    const stop = () => void reader.cancel().catch(() => undefined);
    signal.addEventListener('abort', stop, { once: true });
    let buffer: Uint8Array<ArrayBuffer> = new Uint8Array(0);
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done || signal.aborted) return;
        buffer = join(buffer, value);
        for (;;) {
          const split = headerEnd(buffer);
          if (split < 0) break;
          const header = decoder.decode(buffer.subarray(0, split));
          const length = Number(/content-length:\s*(\d+)/i.exec(header)?.[1] ?? NaN);
          if (!Number.isFinite(length)) {
            buffer = new Uint8Array(0);
            break;
          }
          const start = split + 4;
          if (buffer.byteLength < start + length + 2) break;
          const jpeg = buffer.slice(start, start + length);
          buffer = buffer.subarray(start + length + 2);
          await paint(element, jpeg, meta(header));
        }
      }
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }

  function join(previous: Uint8Array, next: Uint8Array): Uint8Array<ArrayBuffer> {
    const merged = new Uint8Array(previous.byteLength + next.byteLength);
    merged.set(previous);
    merged.set(next, previous.byteLength);
    return merged;
  }

  function headerEnd(bytes: Uint8Array): number {
    for (let index = 0; index + 3 < bytes.length; index++) {
      if (
        bytes[index] === 13 &&
        bytes[index + 1] === 10 &&
        bytes[index + 2] === 13 &&
        bytes[index + 3] === 10
      )
        return index;
    }
    return -1;
  }

  function meta(header: string): { cursor?: { x: number; y: number }; action?: string } {
    const raw = /^x-computer:\s*(.+)$/im.exec(header)?.[1];
    if (!raw) return {};
    try {
      const parsed = JSON.parse(decodeURIComponent(raw)) as {
        cursor?: { x: number; y: number } | null;
        action?: string;
      };
      const cursor =
        parsed.cursor && Number.isFinite(parsed.cursor.x) && Number.isFinite(parsed.cursor.y)
          ? parsed.cursor
          : undefined;
      return { ...(cursor ? { cursor } : {}), ...(parsed.action ? { action: parsed.action } : {}) };
    } catch {
      return {};
    }
  }

  async function paint(
    element: HTMLCanvasElement,
    jpeg: Uint8Array<ArrayBuffer>,
    frame: { cursor?: { x: number; y: number }; action?: string },
  ): Promise<void> {
    if (!jpeg.byteLength) return;
    const bitmap = await createImageBitmap(new Blob([jpeg], { type: 'image/jpeg' }));
    try {
      if (element.width !== bitmap.width) element.width = bitmap.width;
      if (element.height !== bitmap.height) element.height = bitmap.height;
      const context = element.getContext('2d');
      if (!context) return;
      context.drawImage(bitmap, 0, 0);
      if (frame.cursor) agentCursor(context, frame.cursor.x, frame.cursor.y);
    } finally {
      bitmap.close();
    }
  }

  /**
   * A cursor of its own: Koryphaios' pointer, drawn into the preview only. The
   * person's real pointer is untouched, so this is the only place it appears.
   */
  function agentCursor(context: CanvasRenderingContext2D, x: number, y: number): void {
    const width = context.canvas.width;
    const height = context.canvas.height;
    const px = x * width;
    const py = y * height;
    const scale = Math.max(1, Math.min(width, height) / 700);
    const accent = getComputedStyle(context.canvas).getPropertyValue('--color-accent').trim();
    context.save();
    context.beginPath();
    context.arc(px, py, 18 * scale, 0, Math.PI * 2);
    context.strokeStyle = accent;
    context.lineWidth = 2.5 * scale;
    context.stroke();
    context.beginPath();
    context.arc(px, py, 3.5 * scale, 0, Math.PI * 2);
    context.fillStyle = accent;
    context.fill();
    context.beginPath();
    context.moveTo(px, py);
    context.lineTo(px + 11 * scale, py + 24 * scale);
    context.lineTo(px + 4.5 * scale, py + 21 * scale);
    context.lineTo(px + 1 * scale, py + 28 * scale);
    context.closePath();
    context.fillStyle = accent;
    context.strokeStyle = '#0b1220';
    context.lineWidth = 2 * scale;
    context.fill();
    context.stroke();
    context.restore();
  }
</script>

{#if visible}
  <section class="computer-use-live" aria-label="Koryphaios computer use">
    <div class="banner">
      <span class="recording" aria-hidden="true"></span>
      <p class="notice">
        Computer use is <strong>being used</strong> by Koryphaios for {appLabel} · {#if browserTab}Built-in
          browser{:else}window {windowLabel}{/if}
      </p>
      {#if actionLabel}<span class="action" title="Current action">{actionLabel}</span>{/if}
      <button
        type="button"
        class="stop"
        aria-label="Stop computer use"
        disabled={computerUseLive.stopping}
        onclick={() => void computerUseLive.stop()}
      >
        <span class="stop-dot" aria-hidden="true"></span>
        {computerUseLive.stopping ? 'Stopping…' : 'Stop'}
      </button>
    </div>
    {#if computerUseLive.stopError(computerUseLive.sessionId)}
      <p class="scope" role="alert">{computerUseLive.stopError(computerUseLive.sessionId)}</p>
    {/if}
    {#if computerUseLive.interference}<p class="scope" role="status">
        {computerUseLive.interference}
      </p>{/if}
    {#if !browserTab}
      <div class="frame" style="min-height: 160px;">
        <canvas bind:this={canvas} aria-label="Live view of the window Koryphaios is using"
        ></canvas>
        {#if !connected}
          <p class="waiting">{problem || 'Connecting to the window preview…'}</p>
        {/if}
      </div>
      <p class="scope">
        Window-scoped preview · Koryphaios drives this window in the background and your own focus
        and pointer stay where they are.
      </p>
    {/if}
  </section>
{/if}

<style>
  .computer-use-live {
    margin: 0 auto 0.5rem;
    width: 100%;
    max-width: min(100%, 760px);
    overflow: hidden;
    border: 1px solid var(--color-accent);
    box-shadow: 0 0 9px color-mix(in srgb, var(--color-accent) 32%, transparent);
    border-radius: var(--radius-lg, 12px);
    background: var(--color-surface-1);
  }
  .banner {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    padding: 0.5rem 0.7rem;
    border-bottom: 1px solid var(--color-border);
    background: var(--color-surface-2);
  }
  .recording {
    flex: none;
    width: 8px;
    height: 8px;
    border-radius: 999px;
    background: var(--color-error, #ef4444);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-error, #ef4444) 22%, transparent);
    animation: computer-use-pulse 1.6s ease-in-out infinite;
  }
  .notice {
    flex: 1;
    min-width: 0;
    margin: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12px;
    color: var(--color-text-secondary);
  }
  .notice strong {
    color: var(--color-text-primary);
    font-weight: 600;
  }
  .action {
    flex: none;
    padding: 1px 6px;
    border: 1px solid var(--color-border);
    border-radius: 999px;
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: var(--color-text-muted);
  }
  .stop {
    flex: none;
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.28rem 0.65rem;
    border: 1px solid var(--color-border);
    border-radius: 999px;
    background: var(--color-surface-1);
    color: var(--color-text-primary);
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    transition:
      background 120ms ease,
      border-color 120ms ease;
  }
  .stop:hover:not(:disabled) {
    border-color: var(--color-error, #ef4444);
    background: color-mix(in srgb, var(--color-error, #ef4444) 12%, var(--color-surface-1));
  }
  .stop:disabled {
    opacity: 0.6;
    cursor: default;
  }
  .stop-dot {
    width: 8px;
    height: 8px;
    border-radius: 2px;
    background: var(--color-error, #ef4444);
  }
  .frame {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    background: #0b1220;
  }
  .frame canvas {
    display: block;
    width: 100%;
    max-height: 320px;
    object-fit: contain;
  }
  .waiting {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    margin: 0;
    padding: 0.75rem;
    text-align: center;
    font-size: 12px;
    color: var(--color-text-muted);
  }
  .scope {
    margin: 0;
    padding: 0.4rem 0.7rem 0.5rem;
    font-size: 11px;
    color: var(--color-text-muted);
  }
  @keyframes computer-use-pulse {
    0%,
    100% {
      opacity: 1;
    }
    50% {
      opacity: 0.35;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .recording {
      animation: none;
    }
  }
</style>
