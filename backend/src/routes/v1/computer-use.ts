import { Elysia } from 'elysia';
import { revokeComputerAuthority } from '../../computer-use/authority';
import type { ComputerPlatformAdapter } from '@koryphaios/shared';
import { requireLocalRouteAuth } from '../../auth/local-route-auth';
import { getRequestProjectRoot } from '../../runtime/request-project';
import { loadAgentSettings, saveAgentSettings } from '../../agent-settings';
import { createComputerPlatformAdapter } from '../../computer-use/platform';
import { computerScreenshots } from '../../computer-use/screenshots';
import { computerLiveSnapshot } from '../../computer-use/live';
import { previewFrameSource, type PreviewFrameSource } from '../../computer-use/preview';
import {
  computerUsePendingCount,
  stopComputerUse,
  withComputerUseLock,
} from '../../computer-use/control';

const LIVE_BOUNDARY = 'koryframe';

/** Settings-only human control plane. Discovery is explicit, authenticated and not an agent bypass. */
export function createComputerUseRoutes(
  adapter: ComputerPlatformAdapter = createComputerPlatformAdapter(),
) {
  return (
    new Elysia({ prefix: '/api/v1/computer-use' })
      .get('/screenshots/:id', ({ request, params, set }) => {
        if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
        const sessionId = new URL(request.url).searchParams.get('sessionId') ?? '';
        const bytes = computerScreenshots.get(sessionId, params.id);
        if (!bytes) {
          set.status = 404;
          return { ok: false, error: 'Screenshot expired or unavailable' };
        }
        return new Response(Buffer.from(bytes), {
          headers: {
            'Content-Type': 'image/png',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      })
      .get('/status', async ({ request, set }) => {
        if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
        try {
          const status = await adapter.status();
          return {
            ok: true,
            data: {
              ...status,
              enabled: loadAgentSettings(getRequestProjectRoot(request)).computerUse.enabled,
              pending: computerUsePendingCount(),
              live: computerLiveSnapshot(),
            },
          };
        } catch (error) {
          set.status = 503;
          return {
            ok: false,
            error: error instanceof Error ? error.message : 'Computer status unavailable',
          };
        }
      })
      .get('/live/state', ({ request, set }) => {
        if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
        return { ok: true, data: computerLiveSnapshot() };
      })
      /**
       * The chat's live preview: frames of the one window computer use is driving.
       * Window-scoped on purpose — the person asked to watch the work, not to have
       * their desktop mirrored — and read-only: this route cannot act on anything.
       */
      .get('/live', async ({ request, set }) => {
        if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
        const live = computerLiveSnapshot();
        const target = live.active ? live.target : undefined;
        if (!target) {
          set.status = 409;
          return { ok: false, error: 'Computer use is not in effect' };
        }
        const url = new URL(request.url);
        const pinnedApp = url.searchParams.get('appId');
        const pinnedWindow = url.searchParams.get('windowId');
        if (
          (pinnedApp && pinnedApp !== target.appId) ||
          (pinnedWindow && pinnedWindow !== target.windowId)
        ) {
          set.status = 409;
          return { ok: false, error: 'That window is not the one computer use is driving' };
        }
        if (target.scope === 'desktop') {
          set.status = 409;
          return {
            ok: false,
            error: 'The live preview is window-scoped; grant a window to watch it',
          };
        }
        let source: PreviewFrameSource;
        try {
          source = await previewFrameSource(target);
        } catch (error) {
          set.status = 409;
          return {
            ok: false,
            error: error instanceof Error ? error.message : 'Live preview is unavailable',
          };
        }
        let cancelled = false;
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (cancelled) return;
            try {
              const jpeg = await source.capture();
              const snapshot = computerLiveSnapshot();
              // Stop is immediate: never keep painting a desktop nobody is driving.
              if (!snapshot.active) {
                cancelled = true;
                await source.dispose();
                controller.close();
                return;
              }
              // Cursor and action travel with their frame, so the agent's cursor is
              // never drawn at a position belonging to a different image.
              const meta = encodeURIComponent(
                JSON.stringify({
                  action: snapshot.action ?? '',
                  cursor: snapshot.cursor ?? null,
                }),
              );
              controller.enqueue(
                new Uint8Array(
                  Buffer.from(
                    `--${LIVE_BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.byteLength}\r\nX-Computer: ${meta}\r\n\r\n`,
                    'latin1',
                  ),
                ),
              );
              controller.enqueue(new Uint8Array(jpeg));
              controller.enqueue(new Uint8Array(Buffer.from('\r\n', 'latin1')));
            } catch (error) {
              cancelled = true;
              await source.dispose();
              controller.error(error);
            }
          },
          async cancel() {
            cancelled = true;
            await source.dispose();
          },
        });
        return new Response(stream, {
          headers: {
            'Content-Type': `multipart/x-mixed-replace; boundary=${LIVE_BOUNDARY}`,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      })
      .get('/apps', async ({ request, set }) => {
        if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
        try {
          const targets = await withComputerUseLock(async (signal) => {
            const status = await adapter.status();
            signal.throwIfAborted();
            if (!status.available || !status.capabilities.includes('discover'))
              throw new Error('Application discovery is unavailable on this host');
            const result = await adapter.execute({ kind: 'discover' }, signal);
            signal.throwIfAborted();
            return result.targets ?? [];
          });
          return { ok: true, data: { targets } };
        } catch (error) {
          set.status = 503;
          return {
            ok: false,
            error: error instanceof Error ? error.message : 'Application discovery failed',
          };
        }
      })
      .post('/stop', ({ request, set }) => {
        if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
        revokeComputerAuthority();
        const cancelled = stopComputerUse('Computer use stopped by the user');
        const root = getRequestProjectRoot(request);
        const settings = loadAgentSettings(root);
        settings.computerUse.enabled = false;
        saveAgentSettings(root, settings);
        return { ok: true, data: { cancelled, enabled: false } };
      })
  );
}
