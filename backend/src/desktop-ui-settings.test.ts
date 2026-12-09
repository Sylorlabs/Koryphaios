import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadDesktopUiSettings, resetDesktopShortcuts } from './desktop-ui-settings';

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
const originalSettingsPath = process.env.KORYPHAIOS_DESKTOP_UI_SETTINGS_PATH;
const roots: string[] = [];

function asHost(platform: NodeJS.Platform, body: () => void): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  try {
    body();
  } finally {
    if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
  }
}

function useMissingSettingsFile(): void {
  const root = mkdtempSync(join(tmpdir(), 'kory-desktop-ui-test-'));
  roots.push(root);
  process.env.KORYPHAIOS_DESKTOP_UI_SETTINGS_PATH = join(root, 'desktop-ui.json');
}

function voiceKeys() {
  return loadDesktopUiSettings().shortcuts.find((shortcut) => shortcut.id === 'voice_mode')?.keys;
}

afterEach(() => {
  if (originalPlatform) Object.defineProperty(process, 'platform', originalPlatform);
  if (originalSettingsPath === undefined) delete process.env.KORYPHAIOS_DESKTOP_UI_SETTINGS_PATH;
  else process.env.KORYPHAIOS_DESKTOP_UI_SETTINGS_PATH = originalSettingsPath;
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('desktop UI shortcut defaults', () => {
  it('uses Fn for voice push-to-talk in a fresh macOS desktop configuration', () => {
    useMissingSettingsFile();
    asHost('darwin', () => {
      expect(voiceKeys()).toEqual(['Fn']);
    });
  });

  it.each(['linux', 'win32'] as const)(
    'keeps Control+Space as the portable default on %s',
    (platform) => {
      useMissingSettingsFile();
      asHost(platform, () => {
        expect(voiceKeys()).toEqual(['Ctrl', ' ']);
      });
    },
  );

  it('resets macOS shortcuts to Fn', () => {
    useMissingSettingsFile();
    asHost('darwin', () => {
      const settings = resetDesktopShortcuts();
      expect(settings.shortcuts.find((shortcut) => shortcut.id === 'voice_mode')?.keys).toEqual([
        'Fn',
      ]);
    });
  });
});
