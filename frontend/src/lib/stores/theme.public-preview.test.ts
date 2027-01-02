// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { THEME_DEFAULTS, ZOOM_DEFAULT } from '@koryphaios/shared';

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(async () => { throw new Error('No appearance backend in the sample'); }),
  nativeWindow: vi.fn(() => { throw new Error('No native window in the sample'); }),
  nativeWebview: vi.fn(() => { throw new Error('No native webview in the sample'); }),
}));
vi.mock('$app/environment', () => ({ browser: true, dev: false, building: false, version: '' }));
vi.mock('$lib/demo-flags', () => ({ isPublicPreview: true }));
vi.mock('$lib/api.svelte', () => ({ apiFetch: mocks.apiFetch }));
vi.mock('$lib/utils/api-url', () => ({ apiUrl: (path: string) => path }));
vi.mock('$lib/fonts', () => ({ loadFont: vi.fn(async () => undefined) }));
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: mocks.nativeWindow }));
vi.mock('@tauri-apps/api/webview', () => ({ getCurrentWebview: mocks.nativeWebview }));

it('uses deterministic sample appearance and edits only memory, never desktop storage or backend', async () => {
  const key = 'koryphaios-theme';
  const desktop = JSON.stringify({
    ...THEME_DEFAULTS,
    mode: 'light',
    font: 'jetbrains',
    zoom: 1.3,
    dark: {
      preset: 'custom-dark', customBaseColor: '#345678', accent: 'custom',
      customAccent: { main: '#123456', hover: '#345678' }, secondaryAccent: 'gold',
    },
  });
  localStorage.setItem(key, desktop);
  const read = vi.spyOn(Storage.prototype, 'getItem');
  const write = vi.spyOn(Storage.prototype, 'setItem');
  const remove = vi.spyOn(Storage.prototype, 'removeItem');
  const marker = Object.getOwnPropertyDescriptor(window, '__TAURI_INTERNALS__');
  let dispose: (() => void) | undefined;
  const root = document.documentElement;
  const originalStyle = root.getAttribute('style');
  const originalTheme = root.getAttribute('data-theme');

  try {
    // Even if a webview marker is present, public sample scaling stays CSS-only.
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} });
    vi.stubEnv('VITE_KORY_PUBLIC_PREVIEW', '1');
    vi.resetModules();
    const { theme } = await import('./theme.svelte');

    expect(theme.config).toMatchObject({ mode: 'dark', font: THEME_DEFAULTS.font, zoom: THEME_DEFAULTS.zoom,
      dark: THEME_DEFAULTS.dark, light: THEME_DEFAULTS.light });
    expect(theme.dark.customBaseColor).toBeUndefined();
    expect(theme.dark.customAccent).toBeUndefined();
    expect(theme.activeScheme).toBe('dark');

    dispose = theme.init();
    await theme.refresh();
    theme.setFont('jetbrains');
    theme.setZoom(1.3);
    expect(theme.font).toBe('jetbrains');
    expect(theme.zoom).toBe(1.3);
    const multiplier = Math.min(3.5, Math.max(1, Math.min(window.innerWidth / 1280, window.innerHeight / 900)));
    expect(Number(root.style.getPropertyValue('--app-css-zoom'))).toBeCloseTo(1.3 * multiplier, 5);
    theme.reset();
    expect(theme.font).toBe(THEME_DEFAULTS.font);
    expect(theme.zoom).toBe(THEME_DEFAULTS.zoom);
    expect(Number(root.style.getPropertyValue('--app-css-zoom'))).toBeCloseTo((THEME_DEFAULTS.zoom ?? ZOOM_DEFAULT) * multiplier, 5);
    expect(theme.activeScheme).toBe('dark');
    await theme.refresh();
    await Promise.resolve();
    await Promise.resolve();

    expect(read).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(mocks.apiFetch).not.toHaveBeenCalled();
    expect(mocks.nativeWindow).not.toHaveBeenCalled();
    expect(mocks.nativeWebview).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    expect(localStorage.getItem(key)).toBe(desktop);
  } finally {
    dispose?.();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (marker) Object.defineProperty(window, '__TAURI_INTERNALS__', marker);
    else Reflect.deleteProperty(window, '__TAURI_INTERNALS__');
    if (originalStyle === null) root.removeAttribute('style');
    else root.setAttribute('style', originalStyle);
    if (originalTheme === null) root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', originalTheme);
    localStorage.removeItem(key);
  }
});
