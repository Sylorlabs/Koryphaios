import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import type { ComputeOsFamily, OsIconId } from '@koryphaios/shared';
import { hostOS, type NodeHostOS } from './platform';

export interface HostOsInfo {
  family: ComputeOsFamily;
  name: string;
  icon_id: OsIconId;
  arch: string;
}

const LINUX_ICONS: Record<string, OsIconId> = {
  cachyos: 'cachyos',
  arch: 'arch',
  archarm: 'arch',
  manjaro: 'arch',
  endeavouros: 'arch',
  debian: 'debian',
  ubuntu: 'ubuntu',
  linuxmint: 'ubuntu',
  pop: 'ubuntu',
  fedora: 'fedora',
  nobara: 'fedora',
  nixos: 'nixos',
  alpine: 'alpine',
};

export function parseOsRelease(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

function linuxIconFor(id: string, like: string): OsIconId {
  const candidates = [id, ...like.split(/\s+/).filter(Boolean)];
  for (const candidate of candidates) {
    const icon = LINUX_ICONS[candidate.toLowerCase()];
    if (icon) return icon;
  }
  return 'linux';
}

export interface ProbeOptions {
  platform?: NodeHostOS;
  readFile?: (path: string) => string;
  exec?: (command: string, args: string[]) => { stdout?: string } | null;
  arch?: string;
}

/**
 * Probe the host OS. Linux reads /etc/os-release, macOS asks sw_vers, and
 * Windows reads CurrentVersion from the registry. Every failure falls back to
 * an honest generic label instead of throwing.
 */
export function probeHostOs(options: ProbeOptions = {}): HostOsInfo {
  const platform = options.platform ?? hostOS();
  const readFile = options.readFile ?? ((path: string) => readFileSync(path, 'utf-8'));
  const exec =
    options.exec ??
    ((command: string, args: string[]) => {
      try {
        const result = spawnSync(command, args, {
          encoding: 'utf-8',
          timeout: 4000,
          windowsHide: true,
        });
        if (result.status !== 0 || typeof result.stdout !== 'string') return null;
        return { stdout: result.stdout };
      } catch {
        return null;
      }
    });
  const arch = options.arch ?? process.arch;

  if (platform === 'linux') {
    try {
      const release = parseOsRelease(readFile('/etc/os-release'));
      const id = (release.ID ?? '').toLowerCase();
      const name =
        release.PRETTY_NAME || release.NAME || (id ? id[0].toUpperCase() + id.slice(1) : 'Linux');
      return {
        family: 'linux',
        name,
        icon_id: linuxIconFor(id, release.ID_LIKE ?? ''),
        arch,
      };
    } catch {
      return { family: 'linux', name: 'Linux', icon_id: 'linux', arch };
    }
  }

  if (platform === 'darwin') {
    const version = exec('sw_vers', ['-productVersion'])?.stdout?.trim();
    return {
      family: 'macos',
      name: version ? `macOS ${version}` : 'macOS',
      icon_id: 'macos',
      arch,
    };
  }

  if (platform === 'win32') {
    const product = exec('reg', [
      'query',
      'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion',
      '/v',
      'ProductName',
    ])?.stdout;
    const build = exec('reg', [
      'query',
      'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion',
      '/v',
      'CurrentBuildNumber',
    ])?.stdout;
    const productName = /ProductName\s+REG_SZ\s+(.+)/i.exec(product ?? '')?.[1]?.trim();
    const buildNumber = Number(/CurrentBuildNumber\s+REG_SZ\s+(\d+)/i.exec(build ?? '')?.[1] ?? 0);
    const windows11 = buildNumber >= 22000;
    return {
      family: 'windows',
      name: productName || 'Windows',
      icon_id: windows11 ? 'windows11' : 'windows10',
      arch,
    };
  }

  return { family: 'unknown', name: 'Unknown OS', icon_id: 'server', arch };
}
