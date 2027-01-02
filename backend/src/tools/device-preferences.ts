import type { DeviceScope } from './manage-settings-schema';
import {
  APPEARANCE_ACCENTS,
  APPEARANCE_FONTS,
  DEFAULT_DESKTOP_SHORTCUTS,
  THEME_SCHEME,
  ZOOM_STEPS,
  ZOOM_DEFAULT,
  ZOOM_MIN,
  ZOOM_MAX,
  normalizeAppearance,
  type ConcreteThemePreset,
  type ThemeScheme,
} from '@koryphaios/shared';
import { z } from 'zod/v4';
import { loadAppearanceSettings, saveAppearanceSettings } from '../appearance-settings';
import { inputSchema } from '../desktop-customization';
import {
  broadcastDesktopUi,
  loadDesktopUiSettings,
  saveDesktopShortcuts,
  saveWelcomePreferences,
} from '../desktop-ui-settings';
import { getInstalledContext } from '../runtime/context-access';
import { serverLog } from '../logger';
import {
  billingPreferences,
  providerMemoryPreferences,
  describeBillingPreferences,
  spendCapPreferences,
} from './billing-preferences';

const color = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const accentPair = z.strictObject({ main: color, hover: color });
function slot(scheme: ThemeScheme) {
  const presets = (Object.keys(THEME_SCHEME) as ConcreteThemePreset[]).filter(
    (id) => THEME_SCHEME[id] === scheme,
  );
  return z
    .strictObject({
      preset: z.enum(presets),
      accent: z.enum(APPEARANCE_ACCENTS),
      secondaryAccent: z.enum(APPEARANCE_ACCENTS),
      customAccent: accentPair,
      customSecondaryAccent: accentPair,
      customBaseColor: color,
    })
    .partial();
}
const appearance = z
  .strictObject({
    mode: z.enum(['light', 'dark', 'system']),
    font: z.enum(APPEARANCE_FONTS),
    zoom: z.number().min(ZOOM_MIN).max(ZOOM_MAX),
    dark: slot('dark'),
    light: slot('light'),
  })
  .partial();
const welcome = z
  .strictObject({
    homeTitle: z.string().trim().min(1).max(160),
    homeSubtitle: z.string().trim().max(300),
    suggestions: z.boolean(),
    background: z
      .strictObject({
        fit: z.enum(['cover', 'contain', 'fill']),
        position: z.enum([
          'center',
          'top',
          'bottom',
          'left',
          'right',
          'top left',
          'top right',
          'bottom left',
          'bottom right',
        ]),
        opacity: z.number().min(0).max(1),
      })
      .partial(),
  })
  .partial();

// Only rebind navigation and view commands. Voice capture, sending, archiving
// and dismissing dialogs remain under direct user control.
const rebindable = DEFAULT_DESKTOP_SHORTCUTS.map(({ id }) => id).filter(
  (id) =>
    [
      'settings',
      'focus_input',
      'toggle_palette',
      'toggle_zen_mode',
      'toggle_terminal',
      'new_session',
    ].includes(id) || /^jump_to_chat_[1-9]$/.test(id),
);
const chord = z
  .array(z.string())
  .min(2)
  .max(4)
  .refine(
    (keys) =>
      keys[0] === 'Mod' &&
      keys.slice(1, -1).every((key) => key === 'Shift' || key === 'Alt') &&
      new Set(keys).size === keys.length &&
      /^[A-Z0-9,./]$/.test(keys.at(-1) ?? ''),
    'Use Mod, optional Shift or Alt, and one uppercase letter, digit, comma, period or slash.',
  );
const shortcuts = z.partialRecord(z.enum(rebindable), chord);

export function describeDevicePreferences(scope: DeviceScope) {
  switch (scope) {
    case 'billing':
    case 'providerMemory':
    case 'spendCaps':
      return describeBillingPreferences(scope);
    case 'appearance':
      return {
        patch: inputSchema(appearance),
        zoomSteps: ZOOM_STEPS,
        zoomBaseline: ZOOM_DEFAULT,
        hint: 'Dark and light slots merge separately. Custom colors select their custom option.',
      };
    case 'shortcuts':
      return {
        ids: rebindable,
        keys: 'Patch by action ID. Each value is an array starting with Mod, optional Shift or Alt, and one uppercase letter, digit, comma, period or slash.',
      };
    case 'welcome':
      return {
        patch: inputSchema(welcome),
        hint: 'Background placement requires an existing welcome image.',
      };
  }
}

function appearancePreferences(patch?: unknown) {
  const current = normalizeAppearance(loadAppearanceSettings());
  if (patch === undefined) return current;
  const changes = appearance.parse(patch);
  const next = { ...current, ...changes, dark: current.dark, light: current.light };
  for (const scheme of ['dark', 'light'] as const) {
    const edit = changes[scheme];
    if (!edit) continue;
    const slot = { ...current[scheme], ...edit };
    if (edit.customBaseColor && !edit.preset)
      slot.preset = scheme === 'dark' ? 'custom-dark' : 'custom-light';
    if (edit.customAccent && !edit.accent) slot.accent = 'custom';
    if (edit.customSecondaryAccent && !edit.secondaryAccent) slot.secondaryAccent = 'custom';
    if (
      (slot.accent === 'custom' && !slot.customAccent) ||
      (slot.secondaryAccent === 'custom' && !slot.customSecondaryAccent)
    ) {
      throw new Error('Supply both main and hover colors for a custom accent.');
    }
    next[scheme] = slot;
  }
  const saved = saveAppearanceSettings(normalizeAppearance(next));
  broadcastPreferenceChange('appearance');
  return normalizeAppearance(saved);
}

// Only notify clients that their own authenticated settings API needs a refresh.
// The event never carries a project path, saved preferences or authority.
export function broadcastPreferenceChange(scope: 'appearance' | 'project' | 'providerMemory') {
  try {
    getInstalledContext().wsManager.broadcast({
      type: 'desktop.settings.updated',
      payload: { scope },
      timestamp: Date.now(),
    });
  } catch {
    serverLog.debug('Settings update will apply on reload.');
  }
}

function shortcutPreferences(patch?: unknown) {
  let { shortcuts: list } = loadDesktopUiSettings();
  if (patch !== undefined) {
    const changes = shortcuts.parse(patch);
    const next = list.map((item) => ({ ...item, keys: changes[item.id] ?? item.keys }));
    // Resolve equivalent primary modifiers conservatively on either platform.
    for (const { id, keys } of next) {
      if (!changes[id]) continue;
      const signature = (tokens: string[]) =>
        tokens
          .map((k) => (k === 'Ctrl' || k === 'Meta' ? 'MOD' : k.toUpperCase()))
          .sort()
          .join('+');
      const clash = next.find(
        (other) => other.id !== id && signature(other.keys) === signature(keys),
      );
      if (clash) throw new Error('Binding conflicts with ' + clash.id + '.');
    }
    const saved = saveDesktopShortcuts(next);
    broadcastDesktopUi(saved);
    list = saved.shortcuts;
  }
  return Object.fromEntries(list.map(({ id, keys }) => [id, keys]));
}

function welcomePreferences(patch?: unknown) {
  let { welcome: current } = loadDesktopUiSettings();
  if (patch !== undefined) {
    const { suggestions, background, ...copy } = welcome.parse(patch);
    if (background && !current.background)
      throw new Error('Choose a welcome image in Settings first.');
    const saved = saveWelcomePreferences({
      ...current,
      ...copy,
      enabled: { suggestions: suggestions ?? current.enabled.suggestions },
      background: current.background && { ...current.background, ...background },
    });
    broadcastDesktopUi(saved);
    current = saved.welcome;
  }
  // Never include image sources, prompt text, skills or execution choices.
  const { homeTitle, homeSubtitle, enabled, background } = current;
  return {
    homeTitle,
    homeSubtitle,
    suggestions: enabled.suggestions,
    background: background
      ? { fit: background.fit, position: background.position, opacity: background.opacity }
      : null,
  };
}

export function devicePreferences(scope: DeviceScope, patch?: unknown) {
  switch (scope) {
    case 'billing':
      return billingPreferences(patch);
    case 'providerMemory': {
      const result = providerMemoryPreferences(patch);
      if (patch !== undefined) broadcastPreferenceChange('providerMemory');
      return result;
    }
    case 'spendCaps':
      return spendCapPreferences(patch);
    case 'appearance':
      return appearancePreferences(patch);
    case 'shortcuts':
      return shortcutPreferences(patch);
    case 'welcome':
      return welcomePreferences(patch);
  }
}
