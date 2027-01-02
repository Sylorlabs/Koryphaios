import { expect, test } from 'bun:test';
import { probeHostIdentity } from './platform';

test('Linux uses the distro ID and prefers /etc/os-release', () => {
  const reads: string[] = [];
  const info = probeHostIdentity({
    platform: 'linux',
    readFile(path) {
      reads.push(path);
      return 'ID="linuxmint"\nID_LIKE="ubuntu debian"\nPRETTY_NAME="Linux Mint"';
    },
  });
  expect(info).toEqual({ family: 'linux', name: 'Linux Mint', icon_id: 'linuxmint' });
  expect(reads).toEqual(['/etc/os-release']);
});

test('Linux falls back to the vendor file and does not guess related distro icons', () => {
  const reads: string[] = [];
  const info = probeHostIdentity({
    platform: 'linux',
    readFile(path) {
      reads.push(path);
      if (path === '/etc/os-release') throw new Error('missing');
      return 'ID="unrecognized-distro"\nID_LIKE=fedora\nNAME="Unrecognized Linux"';
    },
  });
  expect(info).toEqual({ family: 'linux', name: 'Unrecognized Linux', icon_id: 'linux' });
  expect(reads).toEqual(['/etc/os-release', '/usr/lib/os-release']);
  expect(
    probeHostIdentity({
      platform: 'linux',
      readFile() {
        throw new Error('missing');
      },
    }).icon_id,
  ).toBe('linux');
});

test('Apple and Windows platform icons do not read Linux files', () => {
  const readFile = () => {
    throw new Error('should not read Linux files');
  };
  expect(probeHostIdentity({ platform: 'darwin', readFile }).icon_id).toBe('macos');
  expect(probeHostIdentity({ platform: 'win32', readFile }).icon_id).toBe('windows11');
});
