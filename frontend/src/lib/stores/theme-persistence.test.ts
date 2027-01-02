import { beforeEach, describe, expect, it, vi } from 'vitest';
import { THEME_PRESETS } from '../theme-palette';

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(
    async (_url: string, _init?: RequestInit) =>
      new Response(JSON.stringify({ ok: true }), { status: 200 }),
  ),
}));

vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false, version: '' }));
vi.mock('$lib/api.svelte', () => ({ apiFetch: mocks.apiFetch }));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('$lib/fonts', () => ({ loadFont: vi.fn(async () => undefined) }));

// happy-dom's matchMedia does not track OS preference changes; a controllable
// stub lets the tests flip the system scheme and fire the change listener.
let prefersLight = false;
const mediaListeners = new Set<() => void>();
const mediaQueryList = {
  get matches() {
    return prefersLight;
  },
  media: '(prefers-color-scheme: light)',
  onchange: null,
  addEventListener: (_type: string, listener: () => void) => {
    mediaListeners.add(listener);
  },
  removeEventListener: (_type: string, listener: () => void) => {
    mediaListeners.delete(listener);
  },
  addListener: (listener: () => void) => mediaListeners.add(listener),
  removeListener: (listener: () => void) => mediaListeners.delete(listener),
  dispatchEvent: () => true,
};
window.matchMedia = vi.fn().mockImplementation(() => mediaQueryList) as never;

function setSystemScheme(scheme: 'light' | 'dark') {
  prefersLight = scheme === 'light';
  for (const listener of [...mediaListeners]) listener();
}

import { theme } from './theme.svelte';

async function freshStore(persisted: unknown) {
  localStorage.setItem('koryphaios-theme', JSON.stringify(persisted));
  vi.resetModules();
  const module = await import('./theme.svelte');
  return module.theme;
}

beforeEach(() => {
  localStorage.clear();
  mocks.apiFetch.mockClear();
  prefersLight = false;
  mediaListeners.clear();
  theme.reset();
  mocks.apiFetch.mockClear();
});

describe('app zoom persistence', () => {
  it('defaults to 100% and applies browser zoom to the whole interface', async () => {
    const fresh = await freshStore({
      version: 2,
      mode: 'dark',
      font: 'inter',
      dark: { preset: 'kintsugi', accent: 'gold', secondaryAccent: 'gold' },
      light: { preset: 'kintsugi-light', accent: 'gold', secondaryAccent: 'gold' },
    });
    expect(fresh.zoom).toBe(0.65);
    fresh.setZoom(1.3);
    expect(fresh.zoom).toBe(1.3);
    fresh.init();

    const root = document.documentElement;
    expect(root.style.getPropertyValue('--app-zoom')).toBe('1.3');
    expect(root.style.getPropertyValue('--app-css-zoom')).toBe('1.3');
    expect(root.style.fontSize).toBe('');
    expect(root.style.getPropertyValue('--text-base')).toBe('');
    expect(root.style.getPropertyValue('--space-4')).toBe('');
    expect(root.style.getPropertyValue('--color-accent')).toBeTruthy();
  });

  it('steps, resets, and survives a reload through localStorage', async () => {
    const fresh = await freshStore({
      version: 2,
      mode: 'dark',
      font: 'inter',
      zoom: 1.3,
      dark: { preset: 'kintsugi', accent: 'gold', secondaryAccent: 'gold' },
      light: { preset: 'kintsugi-light', accent: 'gold', secondaryAccent: 'gold' },
    });
    expect(fresh.zoom).toBe(1.3);

    fresh.zoomIn();
    expect(fresh.zoom).toBe(1.4625);
    fresh.zoomOut();
    expect(fresh.zoom).toBe(1.3);
    fresh.resetZoom();
    expect(fresh.zoom).toBe(0.65);

    const stored = JSON.parse(localStorage.getItem('koryphaios-theme') ?? '{}') as {
      zoom?: number;
    };
    expect(stored.zoom).toBe(0.65);
  });

  it('ignores invalid persisted zoom values', async () => {
    const fresh = await freshStore({
      version: 2,
      mode: 'dark',
      font: 'inter',
      zoom: 'huge',
      dark: { preset: 'kintsugi', accent: 'gold', secondaryAccent: 'gold' },
      light: { preset: 'kintsugi-light', accent: 'gold', secondaryAccent: 'gold' },
    });
    expect(fresh.zoom).toBe(0.65);
  });

  it('moves the old default to the new baseline and preserves a custom percentage', async () => {
    const legacy = {
      version: 2,
      mode: 'dark',
      font: 'inter',
      zoom: 1,
      dark: { preset: 'kintsugi', accent: 'gold', secondaryAccent: 'gold' },
      light: { preset: 'kintsugi-light', accent: 'gold', secondaryAccent: 'gold' },
    };
    const fresh = await freshStore(legacy);
    expect(fresh.zoom).toBe(0.65);
    expect((await freshStore({ ...legacy, zoomBaseline: 0.65 })).zoom).toBe(1);

    fresh.setZoom(0.6825);
    const saved = JSON.parse(localStorage.getItem('koryphaios-theme') ?? '{}');
    expect(saved.zoomBaseline).toBe(0.65);
    expect((await freshStore(saved)).zoom).toBe(0.6825);
  });
});

describe('theme appearance persistence', () => {
  it('keeps primary and secondary custom accents in one persisted v2 appearance model', async () => {
    theme.setCustomAccent({ main: '#123456', hover: '#345678' });
    theme.setCustomSecondaryAccent({ main: '#ABCDEF', hover: '#CDEFFF' });

    await vi.waitFor(() => {
      expect(mocks.apiFetch).toHaveBeenCalledTimes(2);
    });

    const local = JSON.parse(localStorage.getItem('koryphaios-theme') ?? '{}');
    expect(local.version).toBe(2);
    // The active scheme is dark (system preference defaults to dark), so the
    // custom accents land in the dark slot.
    expect(local.dark.customAccent).toEqual({ main: '#123456', hover: '#345678' });
    expect(local.dark.customSecondaryAccent).toEqual({ main: '#ABCDEF', hover: '#CDEFFF' });
    expect(local.dark.accent).toBe('custom');
    expect(local.dark.secondaryAccent).toBe('custom');

    const lastWrite = mocks.apiFetch.mock.calls.at(-1);
    expect(lastWrite?.[0]).toBe('/api/appearance');
    const body = JSON.parse(String(lastWrite?.[1]?.body));
    expect(body.version).toBe(2);
    expect(body.dark.accent).toBe('custom');
    expect(body.dark.secondaryAccent).toBe('custom');
    expect(body.dark.customAccent).toEqual({ main: '#123456', hover: '#345678' });
    expect(body.dark.customSecondaryAccent).toEqual({ main: '#ABCDEF', hover: '#CDEFFF' });
  });
});

describe('theme v1 → v2 migration', () => {
  it('migrates v1 "system" to adaptive mode with both slots', async () => {
    const next = await freshStore({
      preset: 'system',
      accent: 'cyan',
      secondaryAccent: 'violet',
      font: 'inter',
    });
    expect(next.mode).toBe('system');
    expect(next.dark.preset).toBe('kintsugi');
    expect(next.light.preset).toBe('light');
    expect(next.dark.accent).toBe('cyan');
    expect(next.dark.secondaryAccent).toBe('violet');
    expect(next.light.accent).toBe('cyan');
    expect(next.light.secondaryAccent).toBe('violet');
  });

  it('migrates a v1 dark preset into the dark slot', async () => {
    const next = await freshStore({
      preset: 'nord',
      accent: 'amber',
      secondaryAccent: 'amber',
      font: 'inter',
    });
    expect(next.mode).toBe('dark');
    expect(next.dark.preset).toBe('nord');
    expect(next.dark.accent).toBe('amber');
    expect(next.light.preset).toBe('kintsugi-light');
  });

  it('migrates a v1 light preset into the light slot', async () => {
    const next = await freshStore({
      preset: 'light',
      accent: 'rose',
      secondaryAccent: 'rose',
      font: 'inter',
    });
    expect(next.mode).toBe('light');
    expect(next.light.preset).toBe('light');
    expect(next.light.accent).toBe('rose');
    expect(next.dark.preset).toBe('kintsugi');
  });
});

describe('stored unknown values normalize to defaults', () => {
  it('falls back to the slot default accent when a stored accent id is removed', async () => {
    const next = await freshStore({
      version: 2,
      mode: 'light',
      font: 'inter',
      dark: { preset: 'kintsugi', accent: 'gold', secondaryAccent: 'gold' },
      light: { preset: 'nord-light', accent: 'bronze', secondaryAccent: 'bronze' },
    });
    expect(next.light.accent).toBe('gold');
    expect(next.light.secondaryAccent).toBe('gold');
    expect(next.light.preset).toBe('nord-light');
  });

  it('falls back to the light default preset when a stored preset id is removed', async () => {
    const next = await freshStore({
      version: 2,
      mode: 'light',
      font: 'inter',
      dark: { preset: 'kintsugi', accent: 'gold', secondaryAccent: 'gold' },
      light: { preset: 'solarized-light', accent: 'gold', secondaryAccent: 'gold' },
    });
    expect(next.light.preset).toBe('kintsugi-light');
    expect(next.mode).toBe('light');
  });
});

describe('theme mode and scheme behaviour', () => {
  it('applies the light slot when the system prefers light, and flips back', () => {
    theme.setMode('system');
    const cleanup = theme.init();
    setSystemScheme('light');
    expect(theme.activeScheme).toBe('light');
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(document.documentElement.style.getPropertyValue('--color-surface-0')).toBe(
      THEME_PRESETS[theme.light.preset]['--color-surface-0'],
    );

    setSystemScheme('dark');
    expect(theme.activeScheme).toBe('dark');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    expect(document.documentElement.style.getPropertyValue('--color-surface-0')).toBe(
      THEME_PRESETS[theme.dark.preset]['--color-surface-0'],
    );
    cleanup?.();
  });

  it('keeps per-mode custom accents independent', () => {
    theme.setMode('dark');
    theme.setModeCustomAccent('light', 'primary', { main: '#112233', hover: '#445566' });
    expect(theme.light.accent).toBe('custom');
    expect(theme.light.customAccent).toEqual({ main: '#112233', hover: '#445566' });
    expect(theme.dark.customAccent).toBeUndefined();
    expect(theme.currentAccent.main).not.toBe('#112233');
  });

  it('switches mode when setPreset targets the other scheme', () => {
    theme.setMode('dark');
    theme.setPreset('nord-light');
    expect(theme.mode).toBe('light');
    expect(theme.light.preset).toBe('nord-light');
    expect(theme.preset).toBe('nord-light');
  });

  it('ignores a setModePreset for the wrong scheme', () => {
    theme.setMode('dark');
    theme.setModePreset('dark', 'tokyo-day');
    expect(theme.dark.preset).toBe('kintsugi');
    expect(theme.light.preset).toBe('kintsugi-light');
  });

  it('persists and applies custom theme base colors per scheme', async () => {
    theme.setMode('dark');
    theme.setModeCustomTheme('dark', '#2e5a44');
    theme.setModeCustomTheme('light', '#c49a6c');

    expect(theme.dark.preset).toBe('custom-dark');
    expect(theme.dark.customBaseColor).toBe('#2E5A44');
    expect(theme.light.preset).toBe('custom-light');
    expect(theme.light.customBaseColor).toBe('#C49A6C');

    const local = JSON.parse(localStorage.getItem('koryphaios-theme') ?? '{}');
    expect(local.dark.preset).toBe('custom-dark');
    expect(local.dark.customBaseColor).toBe('#2E5A44');
    expect(local.light.preset).toBe('custom-light');
    expect(local.light.customBaseColor).toBe('#C49A6C');

    const expectedDarkPalette = theme.paletteFor('custom-dark', '#2E5A44');
    expect(document.documentElement.style.getPropertyValue('--color-surface-0')).toBe(
      expectedDarkPalette?.['--color-surface-0'],
    );

    // Reloading preserves custom presets and base colors.
    const reloaded = await freshStore(local);
    expect(reloaded.dark.preset).toBe('custom-dark');
    expect(reloaded.dark.customBaseColor).toBe('#2E5A44');
    expect(reloaded.light.preset).toBe('custom-light');
    expect(reloaded.light.customBaseColor).toBe('#C49A6C');
  });

  it('ignores invalid custom base colors and strips malformed stored hex', async () => {
    theme.setModeCustomTheme('dark', 'not-a-color');
    expect(theme.dark.preset).toBe('kintsugi');
    expect(theme.dark.customBaseColor).toBeUndefined();

    const reloaded = await freshStore({
      version: 2,
      mode: 'light',
      font: 'inter',
      dark: { preset: 'obsidian', accent: 'gold', secondaryAccent: 'gold', customBaseColor: 'bad' },
      light: { preset: 'coffee', accent: 'gold', secondaryAccent: 'gold' },
    });
    expect(reloaded.dark.preset).toBe('obsidian');
    expect(reloaded.dark.customBaseColor).toBeUndefined();
    expect(reloaded.light.preset).toBe('coffee');
  });
});

describe('desktop appearance notifications', () => {
  it('refreshes the live page and local cache after initialization without writing back', async () => {
    const fresh = await freshStore(theme.config);
    mocks.apiFetch.mockResolvedValueOnce(Response.json({ ok: true, data: theme.config }));
    fresh.init();
    await vi.waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledTimes(1));
    mocks.apiFetch.mockResolvedValueOnce(
      Response.json({
        ok: true,
        data: {
          ...theme.config,
          mode: 'light',
          font: 'lora',
          zoom: 1.2,
          light: { preset: 'mint', accent: 'emerald', secondaryAccent: 'cyan' },
        },
      }),
    );
    await fresh.refresh();
    expect(fresh.preset).toBe('mint');
    expect(document.documentElement.style.getPropertyValue('--app-zoom')).toBe('1.2');
    expect(document.documentElement.style.getPropertyValue('--font-sans')).toContain('Lora');
    expect(JSON.parse(localStorage.getItem('koryphaios-theme') ?? '{}')).toMatchObject({
      font: 'lora',
      zoom: 1.2,
      mode: 'light',
    });
    expect(mocks.apiFetch.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual([
      'GET',
      'GET',
    ]);
  });
});
