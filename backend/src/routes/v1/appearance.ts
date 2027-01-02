import { Elysia, t } from 'elysia';
import {
  loadAppearanceSettings,
  saveAppearanceSettings,
  type AppearanceSettings,
} from '../../appearance-settings';
import { requireLocalRouteAuth } from '../../auth/local-route-auth';

import {
  APPEARANCE_ACCENTS,
  APPEARANCE_FONTS,
  THEME_SCHEME,
  ZOOM_MIN,
  ZOOM_MAX,
} from '@koryphaios/shared';

const literals = (values: readonly string[]) => t.Union(values.map((value) => t.Literal(value)));
const themePreset = literals(Object.keys(THEME_SCHEME));
const themePresetV1 = literals([...Object.keys(THEME_SCHEME), 'system']);
const accent = literals(APPEARANCE_ACCENTS);
const font = literals(APPEARANCE_FONTS);

const hexColor = t.String({ pattern: '^#[0-9A-Fa-f]{6}$' });

const customAccent = t.Object({
  main: hexColor,
  hover: hexColor,
});

const modeAppearance = t.Object({
  preset: themePreset,
  accent,
  secondaryAccent: accent,
  customAccent: t.Optional(customAccent),
  customSecondaryAccent: t.Optional(customAccent),
  customBaseColor: t.Optional(hexColor),
});

const appearanceBodyV2 = t.Object({
  version: t.Literal(2),
  mode: t.Union([t.Literal('dark'), t.Literal('light'), t.Literal('system')]),
  font,
  zoom: t.Optional(t.Number({ minimum: ZOOM_MIN, maximum: ZOOM_MAX })),
  zoomBaseline: t.Optional(t.Number({ minimum: ZOOM_MIN, maximum: ZOOM_MAX })),
  dark: modeAppearance,
  light: modeAppearance,
});

const appearanceBodyV1 = t.Object({
  preset: themePresetV1,
  accent,
  secondaryAccent: accent,
  font,
  customAccent: t.Optional(customAccent),
  customSecondaryAccent: t.Optional(customAccent),
});

// Both shapes are accepted so an older frontend can keep writing while a newer
// backend serves either surface.
const appearanceBody = t.Union([appearanceBodyV2, appearanceBodyV1]);

export const appearanceRoutes = new Elysia({ prefix: '/api/appearance' })
  .get('/', ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    return { ok: true, data: loadAppearanceSettings() };
  })
  .put(
    '/',
    ({ request, body, set }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      const saved = saveAppearanceSettings(body as AppearanceSettings);
      return { ok: true, data: saved };
    },
    { body: appearanceBody },
  );
