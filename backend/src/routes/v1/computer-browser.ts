import { Elysia, t } from 'elysia';
import { requireLocalRouteAuth } from '../../auth/local-route-auth';
import {
  closeBrowserTab,
  finishBrowserCommand,
  pollBrowserTab,
} from '../../computer-use/browser-tabs';
import {
  connectBrowserTab,
  createBrowserPairing,
  pairedBrowserTab,
} from '../../computer-use/browser-pairing';
import { computerIndicatorContext, requestComputerChat } from '../../computer-use/indicator';
import { computerLiveSnapshot } from '../../computer-use/live';
import { stopComputerSession } from '../../computer-use/session-stop';

const sessionId = t.String({ minLength: 1, maxLength: 256 });
const browserIdentity = {
  sessionId,
  windowId: t.String({ minLength: 1, maxLength: 96 }),
  instanceId: t.String({ minLength: 1, maxLength: 96 }),
};
const page = {
  origin: t.String({ maxLength: 2048 }),
  title: t.String({ maxLength: 256 }),
};
const browserResult = t.Object({
  text: t.Optional(t.String({ maxLength: 12000 })),
  elements: t.Optional(
    t.Array(
      t.Object({
        elementId: t.String({ maxLength: 256 }),
        role: t.String({ maxLength: 96 }),
        name: t.Optional(t.String({ maxLength: 512 })),
        value: t.Optional(t.String({ maxLength: 512 })),
        description: t.Optional(t.String({ maxLength: 512 })),
        x: t.Number(),
        y: t.Number(),
        width: t.Number(),
        height: t.Number(),
        enabled: t.Boolean(),
        actions: t.Array(t.String({ maxLength: 32 }), { maxItems: 8 }),
      }),
      { maxItems: 150 },
    ),
  ),
  interference: t.Optional(
    t.Object({
      kind: t.Union([t.Literal('user-input'), t.Literal('window-changed')]),
      message: t.String({ maxLength: 512 }),
    }),
  ),
});

export const computerBrowserRoutes = new Elysia({ prefix: '/api/v1/computer-use/browser' })
  .post(
    '/pair',
    ({ request, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      try {
        return { ok: true, data: { code: createBrowserPairing(body.sessionId) } };
      } catch {
        set.status = 429;
        return { ok: false, error: 'Too many unclaimed browser pairing links' };
      }
    },
    { body: t.Object({ sessionId }) },
  )
  .post(
    '/connect',
    ({ request, body, set }) => {
      const connected = connectBrowserTab(request, body.code, body.origin);
      if (!connected) {
        set.status = 401;
        return { ok: false, error: 'Pairing link expired or this tab is unavailable' };
      }
      return { ok: true, data: { ...connected, ...computerIndicatorContext() } };
    },
    { body: t.Object({ ...page, code: t.String({ minLength: 1, maxLength: 64 }) }) },
  )
  .post(
    '/poll',
    async ({ request, body, set }) => {
      const paired = pairedBrowserTab(request, body);
      const owner = paired?.owner ?? requireLocalRouteAuth(request, set)?.id;
      if (!owner) return { ok: false, error: 'Unauthorized' };
      try {
        const data = await pollBrowserTab(owner, body, request.signal, paired?.appId);
        const active =
          paired &&
          computerLiveSnapshot(Date.now(), body.sessionId, {
            appId: paired.appId,
            windowId: body.windowId,
          }).active;
        return { ok: true, data, ...(active ? { activity: computerIndicatorContext() } : {}) };
      } catch {
        set.status = 409;
        return { ok: false, error: 'Browser tab could not register' };
      }
    },
    { body: t.Object({ ...browserIdentity, ...page }) },
  )
  .post(
    '/result',
    ({ request, set, body }) => {
      const owner =
        pairedBrowserTab(request, body)?.owner ?? requireLocalRouteAuth(request, set)?.id;
      if (!owner) return { ok: false, error: 'Unauthorized' };
      return { ok: finishBrowserCommand(owner, body, body.result, body.error) };
    },
    {
      body: t.Object({
        ...browserIdentity,
        id: t.String({ maxLength: 96 }),
        error: t.Optional(t.String({ maxLength: 512 })),
        result: t.Optional(browserResult),
      }),
    },
  )
  .post(
    '/close',
    ({ request, set, body }) => {
      const paired = pairedBrowserTab(request, body);
      const owner = paired?.owner ?? requireLocalRouteAuth(request, set)?.id;
      if (!owner) return { ok: false, error: 'Unauthorized' };
      closeBrowserTab(owner, body.sessionId, body.windowId, body.instanceId);
      paired?.release();
      return { ok: true };
    },
    { body: t.Object(browserIdentity) },
  )
  .post(
    '/open',
    ({ request, set, body }) => {
      const paired = pairedBrowserTab(request, body);
      if (!paired) {
        set.status = 401;
        return { ok: false, error: 'Unauthorized' };
      }
      requestComputerChat(paired.appId, body.windowId, body.sessionId);
      return { ok: true };
    },
    { body: t.Object(browserIdentity) },
  )
  .post(
    '/stop',
    async ({ request, set, body }) => {
      const paired = pairedBrowserTab(request, body);
      if (!paired) {
        set.status = 401;
        return { ok: false, error: 'Unauthorized' };
      }
      const { active } = computerLiveSnapshot(Date.now(), body.sessionId, {
        appId: paired.appId,
        windowId: body.windowId,
      });
      closeBrowserTab(paired.owner, body.sessionId, body.windowId, body.instanceId);
      paired.release();
      if (active) await stopComputerSession(body.sessionId);
      return { ok: true };
    },
    { body: t.Object(browserIdentity) },
  );
