import { Elysia, t } from 'elysia';
import { revokeComputerAuthority } from '../../computer-use/authority';
import type { ComputerPlatformAdapter } from '@koryphaios/shared';
import { requireLocalRouteAuth } from '../../auth/local-route-auth';
import { isLoopbackHostname } from '../../auth/host-guard';
import { requestPeer } from '../../auth/request-peer';
import { getRequestProjectRoot } from '../../runtime/request-project';
import { loadAgentSettings, saveAgentSettings } from '../../agent-settings';
import { createComputerPlatformAdapter } from '../../computer-use/platform';
import { computerScreenshots } from '../../computer-use/screenshots';
import { computerLiveActivities, computerLiveSnapshot } from '../../computer-use/live';
import { readComputerChatRequest, setComputerAccent } from '../../computer-use/indicator';
import { stopComputerSession } from '../../computer-use/session-stop';
import { listBrowserTabs } from '../../computer-use/browser-tabs';
import { previewFrameSource, type PreviewFrameSource } from '../../computer-use/preview';
import { validatedToolImages } from '../../tools/tool-images';
import {
  computerUsePendingCount,
  stopComputerUse,
  withComputerUseLock,
} from '../../computer-use/control';

const LIVE_BOUNDARY = 'koryframe';
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function attachmentPng(imageBase64: string | undefined) {
  const [image] = validatedToolImages([{ mimeType: 'image/png', data: imageBase64 }]);
  if (!image) throw new Error('Window capture returned a missing or oversized image');
  const bytes = Buffer.from(image.data, 'base64');
  if (
    bytes.length < 33 ||
    !bytes.subarray(0, 8).equals(PNG_SIGNATURE) ||
    bytes.readUInt32BE(8) !== 13 ||
    bytes.toString('ascii', 12, 16) !== 'IHDR'
  )
    throw new Error('Window capture did not return a PNG');
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (!width || !height || width > 8192 || height > 8192 || width * height > 16_777_216)
    throw new Error('Window capture exceeds the image size limit');
  return bytes;
}

/** Human control plane for agent settings, previews, and explicit composer captures. */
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
      .post(
        '/capture-window',
        async ({ request, set, body }) => {
          if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
          const peer = requestPeer(request)
            ?.toLowerCase()
            .replace(/^::ffff:/, '');
          if (
            !isLoopbackHostname(new URL(request.url).hostname) ||
            (peer && !isLoopbackHostname(peer))
          ) {
            set.status = 403;
            return { ok: false, error: 'Window screenshots are available on this computer only' };
          }
          try {
            return await withComputerUseLock(async (signal) => {
              const status = await adapter.status();
              signal.throwIfAborted();
              if (
                !status.available ||
                !status.capabilities.includes('discover') ||
                !status.capabilities.includes('observe')
              ) {
                const detail = status.limitations.join(' ');
                throw new Error(detail || 'Window screenshots are unavailable on this host');
              }
              const { targets = [] } = await adapter.execute({ kind: 'discover' }, signal);
              signal.throwIfAborted();
              const matches = targets.filter(
                (target) => target.appId === body.appId && target.windowId === body.windowId,
              );
              const target = matches.length === 1 ? matches[0] : undefined;
              if (
                !target ||
                !Number.isSafeInteger(target.pid) ||
                target.pid <= 0 ||
                target.scope === 'desktop' ||
                target.scope === 'browser-tab'
              ) {
                set.status = 409;
                return {
                  ok: false,
                  error: 'The selected window is no longer available for capture',
                };
              }
              const image = await adapter.execute(
                { kind: 'observe', target, purpose: 'attachment' },
                signal,
              );
              signal.throwIfAborted();
              return new Response(attachmentPng(image.imageBase64), {
                headers: {
                  'Content-Type': 'image/png',
                  'Cache-Control': 'no-store',
                  'X-Content-Type-Options': 'nosniff',
                },
              });
            }, request.signal);
          } catch (error) {
            set.status = 503;
            return {
              ok: false,
              error: error instanceof Error ? error.message : 'Window capture failed',
            };
          }
        },
        {
          body: t.Object({
            appId: t.String({ minLength: 1, maxLength: 4096 }),
            windowId: t.String({ minLength: 1, maxLength: 256 }),
          }),
        },
      )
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
        const sessionId = new URL(request.url).searchParams.get('sessionId') ?? undefined;
        return {
          ok: true,
          data: {
            ...computerLiveSnapshot(Date.now(), sessionId),
            activities: computerLiveActivities(),
            openChat: readComputerChatRequest(),
          },
        };
      })
      .post(
        '/indicator',
        ({ request, set, body }) => {
          if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
          if (!setComputerAccent(body.accent)) {
            set.status = 400;
            return { ok: false, error: 'Invalid accent color' };
          }
          return { ok: true };
        },
        { body: t.Object({ accent: t.String({ maxLength: 7 }) }) },
      )
      .post(
        '/stop-session',
        async ({ request, set, body }) => {
          if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
          if (computerLiveSnapshot(Date.now(), body.sessionId).active)
            await stopComputerSession(body.sessionId);
          return { ok: true };
        },
        { body: t.Object({ sessionId: t.String({ minLength: 1, maxLength: 256 }) }) },
      )
      /**
       * The chat's live preview: frames of the one window computer use is driving.
       * Window-scoped on purpose — the person asked to watch the work, not to have
       * their desktop mirrored — and read-only: this route cannot act on anything.
       */
      .get('/live', async ({ request, set }) => {
        if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
        const url = new URL(request.url);
        const pin = {
          appId: url.searchParams.get('appId'),
          windowId: url.searchParams.get('windowId'),
        };
        const sessionId = url.searchParams.get('sessionId') ?? undefined;
        const live = computerLiveSnapshot(Date.now(), sessionId, pin);
        const target = live.target;
        if (!target) {
          set.status = 409;
          return { ok: false, error: 'Computer use is not in effect' };
        }
        if (target.scope === 'desktop' || target.scope === 'browser-tab') {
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
              const snapshot = computerLiveSnapshot(Date.now(), live.sessionId, target);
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
        const searchParams = new URL(request.url).searchParams;
        const sessionId = searchParams.get('sessionId');
        const forSettings = searchParams.has('settings');
        // Settings discovery needs identities/counts, not private window titles.
        const settingsTargets = (targets: Awaited<ReturnType<typeof listBrowserTabs>>) =>
          forSettings ? targets.map((t) => ({ ...t, title: '' })) : targets;
        const tabs =
          sessionId || searchParams.has('settings') ? listBrowserTabs(sessionId ?? '') : [];
        try {
          const targets = await withComputerUseLock(async (signal) => {
            const status = await adapter.status();
            signal.throwIfAborted();
            if (!status.available || !status.capabilities.includes('discover'))
              throw new Error(
                status.limitations.join(' ') || 'Application discovery is unavailable on this host',
              );
            const result = await adapter.execute({ kind: 'discover' }, signal);
            signal.throwIfAborted();
            return result.targets ?? [];
          });
          return { ok: true, data: { targets: settingsTargets([...tabs, ...targets]) } };
        } catch (error) {
          if (tabs.length)
            return {
              ok: true,
              data: {
                targets: settingsTargets(tabs),
                ...(forSettings
                  ? {
                      limitations: [
                        error instanceof Error ? error.message : 'Native app discovery unavailable',
                      ],
                    }
                  : {}),
              },
            };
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
