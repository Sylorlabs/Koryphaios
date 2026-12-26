import { describe, expect, it } from 'vitest';
import { OS_ICON_IDS } from '@koryphaios/shared';
import { OS_ICON_SVGS, osIconLabel, osIconSvg, resolveOsIconId } from './os-icons';

describe('OS icon registry', () => {
  it('covers every shared icon id with a bundled local SVG', () => {
    for (const id of OS_ICON_IDS) {
      expect(OS_ICON_SVGS[id]).toContain('<svg');
      expect(OS_ICON_SVGS[id]).not.toMatch(/https?:\/\/(?!www\.w3\.org)/);
    }
    for (const required of [
      'cachyos',
      'arch',
      'debian',
      'ubuntu',
      'fedora',
      'nixos',
      'alpine',
      'linux',
      'windows11',
      'windows10',
      'macos',
      'vm',
      'server',
    ]) {
      expect(OS_ICON_IDS).toContain(required);
    }
  });

  it('resolves exact icon id first, then os family, then generic fallback', () => {
    expect(resolveOsIconId('debian', 'windows')).toBe('debian');
    expect(resolveOsIconId('unknown-icon', 'windows')).toBe('windows11');
    expect(resolveOsIconId('unknown-icon', 'macos')).toBe('macos');
    expect(resolveOsIconId('unknown-icon', 'linux')).toBe('linux');
    expect(resolveOsIconId('unknown-icon', 'unknown')).toBe('server');
    expect(resolveOsIconId(null, null)).toBe('server');
    expect(resolveOsIconId('', undefined)).toBe('server');
  });

  it('never returns an empty glyph', () => {
    expect(osIconSvg('not-a-real-icon', 'linux')).toBe(OS_ICON_SVGS.linux);
    expect(osIconSvg(null, null)).toBe(OS_ICON_SVGS.server);
    expect(osIconLabel('windows11')).toBe('Windows 11');
    expect(osIconLabel('nope', 'linux')).toBe('Linux');
  });
});
