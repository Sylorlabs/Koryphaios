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

/**
 * Local, bundled OS icon registry. No external URLs: every glyph is inline SVG
 * shipped with the app so the picker and settings pane work offline.
 */
export const OS_ICON_SVGS: Record<OsIconId, string> = {
  cachyos: svg(
    '<rect x="1" y="1" width="22" height="22" rx="5" fill="#0e7490"/><path d="M16.8 8.6a6 6 0 1 0 0 6.8" fill="none" stroke="#ffffff" stroke-width="2.4" stroke-linecap="round"/>',
  ),
  arch: svg(
    '<path d="M12 2.4 21.2 21h-4.6l-1.7-3.5H9.1L7.4 21H2.8L12 2.4Z" fill="#1793d1"/><path d="M12 9.2 14.6 15h-5.2L12 9.2Z" fill="#0d1117" opacity="0.85"/>',
  ),
  debian: svg(
    '<circle cx="12" cy="12" r="10" fill="#a80030"/><path d="M6.6 13.8c2.1 2 6.2 2.1 9.3-.3 1.6-1.3 2.3-3 1.8-4.7" fill="none" stroke="#ffffff" stroke-width="1.9" stroke-linecap="round"/><path d="M17.7 8.8c.5.7.5 1.6.2 2.4" fill="none" stroke="#ffffff" stroke-width="1.6" stroke-linecap="round"/>',
  ),
  ubuntu: svg(
    '<circle cx="12" cy="12" r="10" fill="#e95420"/><circle cx="12" cy="12" r="2.1" fill="#ffffff"/><circle cx="17.4" cy="7.8" r="1.7" fill="#ffffff"/><circle cx="17.4" cy="16.2" r="1.7" fill="#ffffff"/><circle cx="8" cy="12" r="1.7" fill="#ffffff"/>',
  ),
  fedora: svg(
    '<circle cx="12" cy="12" r="10" fill="#51a2da"/><path d="M15.8 7.2c-2.8-.8-5.2.6-5.8 2.9-.5 1.9-.4 4.5-.6 6.2-.1 1.1-.8 1.7-1.9 1.6" fill="none" stroke="#ffffff" stroke-width="2" stroke-linecap="round"/><path d="M9.9 12.4h5.2" stroke="#ffffff" stroke-width="2" stroke-linecap="round"/>',
  ),
  nixos: svg(
    '<rect x="1" y="1" width="22" height="22" rx="5" fill="#5277c3"/><g stroke="#ffffff" stroke-width="1.8" stroke-linecap="round"><path d="M12 4.2v15.6"/><path d="m5.2 8.1 13.6 7.8"/><path d="m18.8 8.1-13.6 7.8"/><path d="m9 5.4 6 13.2"/><path d="m15 5.4-6 13.2"/></g>',
  ),
  alpine: svg(
    '<rect x="1" y="1" width="22" height="22" rx="5" fill="#0f4c81"/><path d="M3.2 18.6 9.4 8l2.9 4.7 1.5-2.4 6.9 8.3H3.2Z" fill="#ffffff"/><path d="m9.4 8 1.6 2.7-1.8 2.8-1.5-2.4L9.4 8Z" fill="#9ecbff"/>',
  ),
  linux: svg(
    '<rect x="1" y="1" width="22" height="22" rx="5" fill="#3b4252"/><ellipse cx="12" cy="14.6" rx="5.3" ry="6" fill="#f8fafc"/><circle cx="12" cy="8.2" r="3.4" fill="#f8fafc"/><circle cx="10.6" cy="7.8" r="0.7" fill="#0f172a"/><circle cx="13.4" cy="7.8" r="0.7" fill="#0f172a"/><path d="m10.6 9.6 1.4.9 1.4-.9-1.4 1.6-1.4-1.6Z" fill="#f59e0b"/><path d="M7.2 20.2c1.3-.8 2.7-1.2 4.8-1.2s3.5.4 4.8 1.2" fill="none" stroke="#f59e0b" stroke-width="1.6" stroke-linecap="round"/>',
  ),
  windows11: svg(
    '<rect x="2" y="2" width="9.2" height="9.2" rx="1.2" fill="#0078d4"/><rect x="12.8" y="2" width="9.2" height="9.2" rx="1.2" fill="#0078d4"/><rect x="2" y="12.8" width="9.2" height="9.2" rx="1.2" fill="#0078d4"/><rect x="12.8" y="12.8" width="9.2" height="9.2" rx="1.2" fill="#0078d4"/>',
  ),
  windows10: svg(
    '<path d="M2 3.2 10.9 2v9H2V3.2Z" fill="#00a4ef"/><path d="M12 1.8 22 0.6v10.4h-10V1.8Z" fill="#00a4ef"/><path d="M2 12.4h8.9v9L2 20.2v-7.8Z" fill="#00a4ef"/><path d="M12 12.4h10v10.4l-10-1.2v-9.2Z" fill="#00a4ef"/>',
  ),
  macos: svg(
    '<rect x="1" y="1" width="22" height="22" rx="5" fill="#1f2937"/><path d="M16.5 12.7c0-2 1.6-3 1.7-3.1-1-1.4-2.4-1.6-2.9-1.6-1.2-.1-2.4.7-3 .7-.6 0-1.6-.7-2.6-.7-1.3 0-2.6.8-3.3 2-1.4 2.5-.4 6.1 1 8.1.7 1 1.5 2.1 2.6 2 1 0 1.4-.7 2.7-.7 1.2 0 1.6.7 2.7.7 1.2 0 1.9-1.1 2.6-2.1.8-1.2 1.1-2.3 1.2-2.4-.1 0-2.6-1-2.7-3.9ZM14.5 6.4c.6-.7 1-1.7.9-2.7-.9 0-1.9.6-2.5 1.3-.6.6-1 1.6-.9 2.6 1 .1 2-.5 2.5-1.2Z" fill="#e5e7eb"/>',
  ),
  vm: svg(
    '<rect x="1" y="1" width="22" height="22" rx="5" fill="#312e81"/><rect x="4" y="5" width="16" height="10.5" rx="1.8" fill="none" stroke="#c7d2fe" stroke-width="1.7"/><path d="M9 19h6M12 15.5V19" stroke="#c7d2fe" stroke-width="1.7" stroke-linecap="round"/><path d="m10.4 8.2 3.3 2.3-3.3 2.3V8.2Z" fill="#a5b4fc"/>',
  ),
  server: svg(
    '<rect x="1" y="1" width="22" height="22" rx="5" fill="#334155"/><rect x="4.5" y="5" width="15" height="5.5" rx="1.4" fill="none" stroke="#e2e8f0" stroke-width="1.6"/><rect x="4.5" y="13.5" width="15" height="5.5" rx="1.4" fill="none" stroke="#e2e8f0" stroke-width="1.6"/><circle cx="7.4" cy="7.8" r="1" fill="#38bdf8"/><circle cx="7.4" cy="16.2" r="1" fill="#38bdf8"/>',
  ),
};

export const OS_ICON_LABELS: Record<OsIconId, string> = {
  cachyos: 'CachyOS',
  arch: 'Arch Linux',
  debian: 'Debian',
  ubuntu: 'Ubuntu',
  fedora: 'Fedora',
  nixos: 'NixOS',
  alpine: 'Alpine Linux',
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
