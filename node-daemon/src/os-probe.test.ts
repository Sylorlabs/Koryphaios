import { expect, test } from 'bun:test';
import { probeHostOs } from './os-probe';

test('remote Linux hosts use their exact distro icon from the vendor fallback', () => {
  const reads: string[] = [];
  const info = probeHostOs({
    platform: 'linux',
    arch: 'x64',
    readFile: (path) => {
      reads.push(path);
      if (path === '/etc/os-release') throw new Error('missing');
      return 'ID=rocky\nID_LIKE="rhel centos fedora"\nPRETTY_NAME="Rocky Linux"';
    },
  });
  expect(reads).toEqual(['/etc/os-release', '/usr/lib/os-release']);
  expect(info).toEqual({ family: 'linux', name: 'Rocky Linux', icon_id: 'rocky', arch: 'x64' });
});

test('remote Linux hosts never borrow a parent distro icon', () => {
  expect(probeHostOs({
    platform: 'linux',
    readFile: () => 'ID=unknown-derivative\nID_LIKE="arch"',
  }).icon_id).toBe('linux');
  expect(probeHostOs({
    platform: 'linux',
    readFile: () => { throw new Error('missing'); },
  }).icon_id).toBe('linux');
});
