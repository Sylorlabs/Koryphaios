/**
 * Host OS helpers for the companion node daemon. This is the only module in
 * `node-daemon` that asks which OS the daemon runs on.
 */

import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';

export type NodeHostOS = 'linux' | 'darwin' | 'win32' | 'other';

export function hostOS(): NodeHostOS {
  const platform = process.platform;
  if (platform === 'linux') return 'linux';
  if (platform === 'darwin') return 'darwin';
  if (platform === 'win32') return 'win32';
  return 'other';
}

export function isLinuxHost(): boolean {
  return hostOS() === 'linux';
}

export function isMacHost(): boolean {
  return hostOS() === 'darwin';
}

export function isWindowsHost(): boolean {
  return hostOS() === 'win32';
}

export function executableSuffixes(): readonly string[] {
  return isWindowsHost() ? ['', '.exe', '.cmd', '.bat'] : [''];
}

/** First non-internal IPv4 address, preferring private LAN ranges. */
export function lanIpv4Address(): string {
  const interfaces = networkInterfaces();
  const candidates: string[] = [];
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      if (isIP(entry.address) !== 4) continue;
      candidates.push(entry.address);
    }
  }
  const rank = (address: string): number => {
    if (address.startsWith('192.168.')) return 0;
    if (address.startsWith('10.')) return 1;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) return 2;
    return 3;
  };
  candidates.sort((a, b) => rank(a) - rank(b));
  return candidates[0] ?? '127.0.0.1';
}
