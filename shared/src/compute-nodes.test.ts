import { describe, expect, test } from 'bun:test';
import { buildNodeSetupCommand, buildNodeSetupPrompt, linuxDistroIconId, OS_ICON_IDS, resolveOsIconId } from './compute-nodes';

describe('Linux distribution icons', () => {
  test('each distribution has a canonical ID distinct from non-Linux icons', () => {
    const other = new Set(['windows11', 'windows10', 'macos', 'server', 'vm']);
    for (const id of OS_ICON_IDS) {
      expect(linuxDistroIconId(id)).toBe(other.has(id) ? 'linux' : id);
    }
  });

  test('matches known os-release values and aliases without changing explicit icon resolution', () => {
    for (const [value, icon] of [
      [' Ubuntu ', 'ubuntu'],
      ['archlinux', 'arch'],
      ['CachyOS', 'cachyos'],
      ['linuxmint', 'linuxmint'],
      ['pop_os', 'pop'],
      ['opensuse-tumbleweed', 'opensuse'],
      ['opensuse-leap', 'opensuse'],
      ['sles', 'suse'],
      ['redhat', 'rhel'],
      ['rockylinux', 'rocky'],
      ['centos-stream', 'centos'],
    ] as const) {
      expect(linuxDistroIconId(value)).toBe(icon);
    }
    expect(resolveOsIconId('archlinux', 'linux')).toBe('linux');
    expect(resolveOsIconId('rocky', 'windows')).toBe('rocky');
  });

  test('never guesses by partial match, ID_LIKE list or object property', () => {
    for (const id of [
      '',
      'unknown',
      'ubuntu-derived',
      'debian ubuntu',
      '__proto__',
      'constructor',
    ]) {
      expect(linuxDistroIconId(id)).toBe('linux');
    }
  });
});

test('compute setup wording distinguishes real target detection from unenforced guarantees', () => {
  for (const os of ['linux', 'macos', 'windows'] as const) {
    const prompt = buildNodeSetupPrompt(os);
    expect(prompt).toContain(buildNodeSetupCommand(os));
    expect(prompt).toContain('not tested installation compatibility');
    expect(prompt).toContain('guest agent execution is not available');
    expect(prompt).not.toContain('Host Sandbox (cgroup) mode is the default');
    expect(prompt).toContain(os === 'linux' ? 'systemd-run is present' : 'without enforced hard CPU/RAM limits');
  }
});
