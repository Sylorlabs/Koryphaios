import {
  type SimpleIcon,
  siAlmalinux,
  siAlpinelinux,
  siApple,
  siArchlinux,
  siArtixlinux,
  siAsahilinux,
  siCachyos,
  siCentos,
  siDebian,
  siDeepin,
  siElementary,
  siEndeavouros,
  siFedora,
  siGentoo,
  siKalilinux,
  siKubuntu,
  siLinux,
  siLinuxmint,
  siLubuntu,
  siManjaro,
  siNixos,
  siNobaralinux,
  siOpensuse,
  siPopos,
  siRaspberrypi,
  siRedhat,
  siRockylinux,
  siSlackware,
  siSolus,
  siSteam,
  siSuse,
  siTails,
  siUbuntu,
  siUbuntumate,
  siVoidlinux,
  siXubuntu,
  siZorin,
} from 'simple-icons';
import {
  OS_ICON_IDS,
  resolveOsIconId,
  type ComputeOsFamily,
  type OsIconId,
} from '@koryphaios/shared';

export { OS_ICON_IDS, resolveOsIconId };
export type { OsIconId, ComputeOsFamily };

const svg = (body: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="100%" height="100%" aria-hidden="true" focusable="false">${body}</svg>`;

// Use only static, bundled paths. The picker never interpolates a host-supplied
// name or icon string into markup. See static/os-icon-credits.txt.
function mark(
  icon: SimpleIcon,
  color = icon.hex === '000000' ? 'currentColor' : `#${icon.hex}`,
): string {
  return svg(`<path fill="${color}" d="${icon.path}"/>`);
}

export const OS_ICON_SVGS: Record<OsIconId, string> = {
  macos: mark(siApple),
  windows11: svg(
    '<path fill="#0078d4" d="M1 1h10.25v10.25H1zM12.75 1H23v10.25H12.75zM1 12.75h10.25V23H1zM12.75 12.75H23V23H12.75z"/>',
  ),
  windows10: svg(
    '<path fill="#00a4ef" d="M0 3.4 9.75 2v9.35H0zM11.1 1.8 24 0v11.35H11.1zM0 12.65h9.75V22L0 20.6zM11.1 12.65H24V24l-12.9-1.8z"/>',
  ),
  linux: mark(siLinux, 'currentColor'),
  almalinux: mark(siAlmalinux),
  alpine: mark(siAlpinelinux, 'currentColor'),
  arch: mark(siArchlinux),
  artix: mark(siArtixlinux),
  asahi: mark(siAsahilinux),
  cachyos: mark(siCachyos),
  centos: mark(siCentos, 'currentColor'),
  debian: mark(siDebian),
  deepin: mark(siDeepin),
  elementary: mark(siElementary),
  endeavouros: mark(siEndeavouros),
  fedora: mark(siFedora),
  gentoo: mark(siGentoo, 'currentColor'),
  kali: mark(siKalilinux),
  kubuntu: mark(siKubuntu),
  linuxmint: mark(siLinuxmint),
  lubuntu: mark(siLubuntu),
  manjaro: mark(siManjaro),
  nixos: mark(siNixos),
  nobara: mark(siNobaralinux),
  opensuse: mark(siOpensuse),
  pop: mark(siPopos),
  raspbian: mark(siRaspberrypi),
  rhel: mark(siRedhat),
  rocky: mark(siRockylinux),
  slackware: mark(siSlackware),
  solus: mark(siSolus),
  steamos: mark(siSteam),
  suse: mark(siSuse, 'currentColor'),
  tails: mark(siTails, 'currentColor'),
  ubuntu: mark(siUbuntu),
  'ubuntu-mate': mark(siUbuntumate),
  void: mark(siVoidlinux),
  xubuntu: mark(siXubuntu),
  zorin: mark(siZorin),
  vm: svg(
    '<rect x="1" y="1" width="22" height="22" rx="5" fill="#312e81"/><rect x="4" y="5" width="16" height="10.5" rx="1.8" fill="none" stroke="#c7d2fe" stroke-width="1.7"/><path d="M9 19h6M12 15.5V19" stroke="#c7d2fe" stroke-width="1.7" stroke-linecap="round"/><path d="m10.4 8.2 3.3 2.3-3.3 2.3V8.2Z" fill="#a5b4fc"/>',
  ),
  server: svg(
    '<rect x="1" y="1" width="22" height="22" rx="5" fill="#334155"/><rect x="4.5" y="5" width="15" height="5.5" rx="1.4" fill="none" stroke="#e2e8f0" stroke-width="1.6"/><rect x="4.5" y="13.5" width="15" height="5.5" rx="1.4" fill="none" stroke="#e2e8f0" stroke-width="1.6"/><circle cx="7.4" cy="7.8" r="1" fill="#38bdf8"/><circle cx="7.4" cy="16.2" r="1" fill="#38bdf8"/>',
  ),
};

export const OS_ICON_LABELS: Record<OsIconId, string> = {
  almalinux: 'AlmaLinux',
  alpine: 'Alpine Linux',
  arch: 'Arch Linux',
  artix: 'Artix Linux',
  asahi: 'Asahi Linux',
  cachyos: 'CachyOS',
  centos: 'CentOS',
  debian: 'Debian',
  deepin: 'deepin',
  elementary: 'elementary OS',
  endeavouros: 'EndeavourOS',
  fedora: 'Fedora',
  gentoo: 'Gentoo',
  kali: 'Kali Linux',
  kubuntu: 'Kubuntu',
  linuxmint: 'Linux Mint',
  lubuntu: 'Lubuntu',
  manjaro: 'Manjaro',
  nixos: 'NixOS',
  nobara: 'Nobara Linux',
  opensuse: 'openSUSE',
  pop: 'Pop!_OS',
  raspbian: 'Raspberry Pi OS',
  rhel: 'Red Hat Enterprise Linux',
  rocky: 'Rocky Linux',
  slackware: 'Slackware',
  solus: 'Solus',
  steamos: 'SteamOS',
  suse: 'SUSE',
  tails: 'Tails',
  ubuntu: 'Ubuntu',
  'ubuntu-mate': 'Ubuntu MATE',
  void: 'Void Linux',
  xubuntu: 'Xubuntu',
  zorin: 'Zorin OS',
  linux: 'Linux',
  windows11: 'Windows 11',
  windows10: 'Windows 10',
  macos: 'macOS',
  vm: 'Virtual machine',
  server: 'Server',
};

/** Exact icon_id → os_family → generic server fallback, then bundled SVG. */
export function osIconSvg(
  iconId: string | null | undefined,
  family?: ComputeOsFamily | null,
): string {
  const resolved = resolveOsIconId(iconId, family);
  return OS_ICON_SVGS[resolved] ?? OS_ICON_SVGS.server;
}

export function osIconLabel(
  iconId: string | null | undefined,
  family?: ComputeOsFamily | null,
): string {
  return OS_ICON_LABELS[resolveOsIconId(iconId, family)];
}
