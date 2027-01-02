import { videoHistoryFile } from '../../images/video-history';
import { Elysia, t } from 'elysia';
import { requireLocalRouteAuth } from '../../auth/local-route-auth';
import {
  updateDesktopCustomization,
  broadcastDesktopUi,
  loadDesktopUiSettings,
  requestOnboardingReplay,
  resetDesktopShortcuts,
  saveBillingDisplay,
  saveDesktopShortcuts,
  saveWelcomePreferences,
} from '../../desktop-ui-settings';
import { cloneDefaultWelcomePreferences } from '@koryphaios/shared';

const welcomeBody = t.Object({
  enabled: t.Object({ suggestions: t.Boolean() }),
  homeTitle: t.String({ maxLength: 160 }),
  homeSubtitle: t.String({ maxLength: 300 }),
  suggestionPrompts: t.Record(t.String(), t.String({ maxLength: 20_000 })),
  suggestionCards: t.Record(
    t.String({ maxLength: 120 }),
    t.Object({
      label: t.String({ maxLength: 120 }),
      icon: t.String({ maxLength: 40 }),
      iconSource: t.Optional(t.String({ maxLength: 350_000 })),
      prompt: t.String({ maxLength: 20_000 }),
      provider: t.Optional(t.String({ maxLength: 120 })),
      model: t.Optional(t.String({ maxLength: 240 })),
      reasoning: t.Optional(t.String({ maxLength: 80 })),
      permission: t.Optional(t.String({ maxLength: 80 })),
      skills: t.Array(t.String({ maxLength: 120 }), { maxItems: 30 }),
      enabled: t.Boolean(),
    }),
  ),
  background: t.Optional(
    t.Object({
      source: t.String({ maxLength: 7_000_000 }),
      fit: t.Union([t.Literal('cover'), t.Literal('contain'), t.Literal('fill')]),
      position: t.String({ maxLength: 40 }),
      opacity: t.Number({ minimum: 0, maximum: 1 }),
    }),
  ),
});

const shortcutBody = t.Array(
  t.Object({
    id: t.String({ minLength: 1, maxLength: 80 }),
    keys: t.Array(t.String({ minLength: 1, maxLength: 40 }), {
      minItems: 1,
      maxItems: 5,
    }),
    action: t.Optional(t.String()),
    description: t.Optional(t.String()),
  }),
);

export const desktopUiRoutes = new Elysia({ prefix: '/api/desktop-ui' })
  .get('/', ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    return { ok: true, data: loadDesktopUiSettings() };
  })
  .get(
    '/video/:id',
    ({ request, params, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      const file = videoHistoryFile(params.id);
      if (!file) {
        set.status = 404;
        return { ok: false, error: 'Video no longer in gallery.' };
      }
      return new Response(file, {
        headers: { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' },
      });
    },
    { params: t.Object({ id: t.String({ format: 'uuid' }) }) },
  )
  .post(
    '/customization',
    ({ request, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      try {
        const bg = body.patch?.background;
        if (bg?.kind === 'video' && !videoHistoryFile(bg.historyId)) {
          set.status = 404;
          return { ok: false, error: 'Choose a video still available in the local gallery.' };
        }
        return { ok: true, data: updateDesktopCustomization(body) };
      } catch {
        set.status = 409;
        return {
          ok: false,
          error: 'Could not save this change. Check the current desktop settings and try again.',
        };
      }
    },
    {
      body: t.Object({
        action: t.Union([t.Literal('undo'), t.Literal('reset'), t.Literal('apply')]),
        revision: t.Integer({ minimum: 0 }),
        patch: t.Optional(
          t.Object({
            accent: t.Optional(t.Null()),
            composer: t.Optional(t.Null()),
            home: t.Optional(t.Null()),
            buttons: t.Optional(t.Null()),
            providerIcons: t.Optional(t.Null()),
            background: t.Optional(
              t.Union([
                t.Null(),
                t.Object({
                  kind: t.Union([
                    t.Literal('aquarium'),
                    t.Literal('stars'),
                    t.Literal('glyphs'),
                    t.Literal('aurora'),
                    t.Literal('orbital'),
                    t.Literal('tidal'),
                  ]),
                }),
                t.Object({ kind: t.Literal('video'), historyId: t.String({ format: 'uuid' }) }),
              ]),
            ),
          }),
        ),
      }),
    },
  )
  .put(
    '/billing',
    ({ request, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      const { migrateOnly, ...changes } = body;
      return { ok: true, data: saveBillingDisplay(changes, migrateOnly) };
    },
    {
      body: t.Object(
        {
          excludedProviders: t.Optional(
            t.Array(t.String({ pattern: '^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$' }), { maxItems: 512 }),
          ),
          showSubscriptionApiEquivalent: t.Optional(t.Boolean()),
          viewMode: t.Optional(
            t.Union([t.Literal('cost'), t.Literal('tokens'), t.Literal('limits')]),
          ),
          migrateOnly: t.Optional(t.Boolean()),
        },
        { additionalProperties: false },
      ),
    },
  )
  .put(
    '/welcome',
    ({ request, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      const settings = saveWelcomePreferences(body);
      broadcastDesktopUi(settings);
      return { ok: true, data: settings };
    },
    { body: welcomeBody },
  )
  .post('/welcome/reset', ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    const settings = saveWelcomePreferences(cloneDefaultWelcomePreferences());
    broadcastDesktopUi(settings);
    return { ok: true, data: settings };
  })
  .put(
    '/shortcuts',
    ({ request, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      const settings = saveDesktopShortcuts(body);
      broadcastDesktopUi(settings);
      return { ok: true, data: settings };
    },
    { body: shortcutBody },
  )
  .post('/shortcuts/reset', ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    const settings = resetDesktopShortcuts();
    broadcastDesktopUi(settings);
    return { ok: true, data: settings };
  })
  .post('/onboarding/replay', ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    const settings = requestOnboardingReplay();
    broadcastDesktopUi(settings, true);
    return { ok: true, data: settings };
  });
