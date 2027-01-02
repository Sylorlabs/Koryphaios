/**
 * Compute Nodes & Multi-OS Execution Targets — shared contract.
 *
 * The backend, the `koryphaios-node` daemon, the CLI and the frontend all
 * speak the shapes in this module. Nothing here imports a runtime-specific
 * module so the same file is safe in the Bun server and the browser bundle.
 */

export const COMPUTE_NODE_PROTOCOL_VERSION = 1;
export const COMPUTE_NODE_MDNS_SERVICE = '_koryphaios-node._tcp.local';
export const COMPUTE_NODE_DEFAULT_PORT = 7777;
export const COMPUTE_NODE_DEFAULT_RESERVE_RAM_MB = 2048;
export const COMPUTE_NODE_DEFAULT_RESERVE_CPUS = 2;
export const COMPUTE_NODE_DEFAULT_TTL_SEC = 3600;
export const COMPUTE_NODE_MAX_TTL_SEC = 24 * 60 * 60;
export const COMPUTE_NODE_PAIRING_TTL_MS = 10 * 60 * 1000;
export const COMPUTE_NODE_INVITE_TTL_MS = 15 * 60 * 1000;

// ── OS icons ────────────────────────────────────────────────────────────────

const LINUX_DISTRO_IDS = [
  'almalinux',
  'alpine',
  'arch',
  'artix',
  'asahi',
  'cachyos',
  'centos',
  'debian',
  'deepin',
  'elementary',
  'endeavouros',
  'fedora',
  'gentoo',
  'kali',
  'kubuntu',
  'linuxmint',
  'lubuntu',
  'manjaro',
  'nixos',
  'nobara',
  'opensuse',
  'pop',
  'raspbian',
  'rhel',
  'rocky',
  'slackware',
  'solus',
  'steamos',
  'suse',
  'tails',
  'ubuntu',
  'ubuntu-mate',
  'void',
  'xubuntu',
  'zorin',
] as const;

export const OS_ICON_IDS = [
  'macos',
  'windows11',
  'windows10',
  'linux',
  ...LINUX_DISTRO_IDS,
  'vm',
  'server',
] as const;

export type OsIconId = (typeof OS_ICON_IDS)[number];

type LinuxDistroId = (typeof LINUX_DISTRO_IDS)[number];
const linuxIcons = new Map<string, LinuxDistroId>([
  ...LINUX_DISTRO_IDS.map((id) => [id, id] as const),
  ['alma', 'almalinux'],
  ['alpinelinux', 'alpine'],
  ['archlinux', 'arch'],
  ['archlinuxarm', 'arch'],
  ['artixlinux', 'artix'],
  ['asahilinux', 'asahi'],
  ['centos-stream', 'centos'],
  ['elementaryos', 'elementary'],
  ['endeavour', 'endeavouros'],
  ['kalilinux', 'kali'],
  ['mint', 'linuxmint'],
  ['manjarolinux', 'manjaro'],
  ['nobaralinux', 'nobara'],
  ['opensuse-leap', 'opensuse'],
  ['opensuse-microos', 'opensuse'],
  ['opensuse-slowroll', 'opensuse'],
  ['opensuse-tumbleweed', 'opensuse'],
  ['popos', 'pop'],
  ['pop_os', 'pop'],
  ['raspberrypi', 'raspbian'],
  ['raspberrypios', 'raspbian'],
  ['redhat', 'rhel'],
  ['redhatenterpriselinux', 'rhel'],
  ['rockylinux', 'rocky'],
  ['sle-micro', 'suse'],
  ['sled', 'suse'],
  ['sles', 'suse'],
  ['ubuntumate', 'ubuntu-mate'],
  ['voidlinux', 'void'],
  ['zorinos', 'zorin'],
]);

/** Match the os-release ID only. ID_LIKE and display names can misidentify derivatives. */
export function linuxDistroIconId(id: string): OsIconId {
  return linuxIcons.get(id.trim().toLowerCase()) ?? 'linux';
}

export type ComputeOsFamily = 'linux' | 'windows' | 'macos' | 'unknown';

const OS_FAMILY_ICON: Record<ComputeOsFamily, OsIconId> = {
  linux: 'linux',
  windows: 'windows11',
  macos: 'macos',
  unknown: 'server',
};

export function isOsIconId(value: unknown): value is OsIconId {
  return typeof value === 'string' && (OS_ICON_IDS as readonly string[]).includes(value);
}

/**
 * Strict resolution order: exact icon_id, then os_family, then the generic
 * server fallback. Never guesses from a display name.
 */
export function resolveOsIconId(
  iconId: string | null | undefined,
  family: ComputeOsFamily | null | undefined,
): OsIconId {
  if (isOsIconId(iconId)) return iconId;
  if (family && family in OS_FAMILY_ICON) return OS_FAMILY_ICON[family];
  return 'server';
}

// ── Targets ─────────────────────────────────────────────────────────────────

export type ExecutionTargetKind = 'host_cgroup' | 'host_process' | 'kvm_vm';
export type IsolationBadge = 'host-cgroup' | 'host-process' | 'kvm-vm';
export type ExecutionBackend = 'host_cgroup' | 'host_process' | 'kvm';
export type TargetIdentitySource = 'sidecar' | 'heuristic' | 'probe' | 'host';

export function isolationForKind(kind: ExecutionTargetKind): IsolationBadge {
  if (kind === 'host_cgroup') return 'host-cgroup';
  if (kind === 'kvm_vm') return 'kvm-vm';
  return 'host-process';
}

export function isolationLabel(badge: IsolationBadge): string {
  if (badge === 'host-cgroup') return 'Host Cgroup';
  if (badge === 'kvm-vm') return 'KVM VM';
  return 'Host Process';
}

/** `.kory.json` sidecar written next to an image or edited from Node Settings. */
export interface TargetSidecar {
  display_name?: string;
  base_os?: string;
  icon_id?: OsIconId;
  min_ram_mb?: number;
  default_ram_mb?: number;
  default_cpus?: number;
  gui_capable?: boolean;
  backend?: ExecutionBackend;
}

/** Raw metadata returned by libosinfo (`osinfo-detect`) or libguestfs (`virt-inspector`). */
export interface ProbeMetadata {
  display_name?: string;
  base_os?: string;
  os_family?: ComputeOsFamily;
  icon_id?: OsIconId;
  gui_capable?: boolean;
}

export interface ComputeExecutionTarget {
  id: string;
  node_id: string;
  display_name: string;
  kind: ExecutionTargetKind;
  isolation: IsolationBadge;
  os_family: ComputeOsFamily;
  icon_id: OsIconId;
  base_os: string;
  backend: ExecutionBackend;
  gui_capable: boolean;
  min_ram_mb: number;
  default_ram_mb: number;
  default_cpus: number;
  available: boolean;
  unavailable_reason?: string | null;
  boot_estimate_sec: number;
  image_path?: string | null;
  source: TargetIdentitySource;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : undefined;
}

/** Sanitize an untrusted `.kory.json` object. Invalid fields are dropped, never coerced. */
export function parseTargetSidecar(raw: unknown): TargetSidecar | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const sidecar: TargetSidecar = {};
  if (typeof record.display_name === 'string' && record.display_name.trim())
    sidecar.display_name = record.display_name.trim().slice(0, 80);
  if (typeof record.base_os === 'string' && record.base_os.trim())
    sidecar.base_os = record.base_os.trim().slice(0, 80);
  if (isOsIconId(record.icon_id)) sidecar.icon_id = record.icon_id;
  const minRam = positiveNumber(record.min_ram_mb);
  if (minRam) sidecar.min_ram_mb = minRam;
  const defaultRam = positiveNumber(record.default_ram_mb);
  if (defaultRam) sidecar.default_ram_mb = defaultRam;
  const defaultCpus = positiveNumber(record.default_cpus);
  if (defaultCpus) sidecar.default_cpus = defaultCpus;
  if (typeof record.gui_capable === 'boolean') sidecar.gui_capable = record.gui_capable;
  if (
    record.backend === 'kvm' ||
    record.backend === 'host_cgroup' ||
    record.backend === 'host_process'
  )
    sidecar.backend = record.backend;
  return Object.keys(sidecar).length > 0 ? sidecar : null;
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

export interface ImageIdentity {
  display_name: string;
  base_os: string;
  icon_id: OsIconId;
  os_family: ComputeOsFamily;
  gui_capable: boolean;
  source: TargetIdentitySource;
}

/**
 * Filename / volume-label heuristics. These recognize named variants (Tiny 11,
 * LTSC, NoCloud) and the common distribution images, and return null when the
 * name says nothing useful so raw probe metadata can win.
 */
export function classifyImageHeuristic(
  filename: string | undefined,
  volumeLabel?: string | undefined,
): ImageIdentity | null {
  const raw = `${filename ?? ''} ${volumeLabel ?? ''}`.toLowerCase();
  if (!raw.trim()) return null;

  if (/tiny[\s._-]*11/.test(raw)) {
    return {
      display_name: 'Tiny 11',
      base_os: 'Windows 11',
      icon_id: 'windows11',
      os_family: 'windows',
      gui_capable: true,
      source: 'heuristic',
    };
  }

  const hasNocloud = /\bnocloud\b/.test(raw);
  const nameSuffix = (base: string) => (hasNocloud ? `${base} (NoCloud)` : base);

  const distroPatterns: Array<{
    pattern: RegExp;
    label: (match: RegExpExecArray) => string;
    icon: OsIconId;
    base: string;
  }> = [
    {
      pattern: /cachyos/,
      label: () => 'CachyOS',
      icon: 'cachyos',
      base: 'CachyOS Linux',
    },
    {
      pattern: /archlinux|arch[\s._-]?linux|\barch\b/,
      label: () => 'Arch Linux',
      icon: 'arch',
      base: 'Arch Linux',
    },
    {
      pattern: /ubuntu[\s._-]*(\d{2}[._]\d{2})?/,
      label: (m) => `Ubuntu${m[1] ? ` ${m[1].replace('_', '.')}` : ''}`,
      icon: 'ubuntu',
      base: 'Ubuntu',
    },
    {
      pattern: /debian[\s._-]*(\d{1,2})?/,
      label: (m) => `Debian${m[1] ? ` ${m[1]}` : ''}`,
      icon: 'debian',
      base: 'Debian',
    },
    {
      pattern: /fedora[\s._-]*(\d{1,2})?/,
      label: (m) => `Fedora${m[1] ? ` ${m[1]}` : ''}`,
      icon: 'fedora',
      base: 'Fedora Linux',
    },
    {
      pattern: /nixos/,
      label: () => 'NixOS',
      icon: 'nixos',
      base: 'NixOS',
    },
    {
      pattern: /alpine/,
      label: () => 'Alpine Linux',
      icon: 'alpine',
      base: 'Alpine Linux',
    },
    {
      pattern: /win(dows)?[\s._-]*(11|10)|windows/,
      label: (m) => {
        const version = /11/.test(m[0]) ? '11' : /10/.test(m[0]) ? '10' : '';
        const ltsc = /ltsc|ltsb|ltc/.test(raw);
        return `Windows${version ? ` ${version}` : ''}${ltsc ? ' LTSC' : ''}`;
      },
      icon: /11/.test(raw) ? 'windows11' : /10|ltsc|ltsb|ltc/.test(raw) ? 'windows10' : 'windows11',
      base: 'Windows',
    },
    {
      pattern: /macos|osx|mac[\s._-]?os/,
      label: () => 'macOS',
      icon: 'macos',
      base: 'macOS',
    },
  ];

  for (const entry of distroPatterns) {
    const match = entry.pattern.exec(raw);
    if (!match) continue;
    const base = entry.label(match);
    const display = /windows/.test(raw) || /win/.test(base) ? base : nameSuffix(base);
    const windows = entry.icon.startsWith('windows');
    const mac = entry.icon === 'macos';
    return {
      display_name: display,
      base_os: entry.base,
      icon_id: entry.icon,
      os_family: windows ? 'windows' : mac ? 'macos' : 'linux',
      gui_capable: !/nocloud|alpine/.test(raw),
      source: 'heuristic',
    };
  }

  return null;
}

export interface ResolveTargetIdentityInput {
  filename?: string;
  volumeLabel?: string;
  sidecar?: TargetSidecar | null;
  probe?: ProbeMetadata | null;
}

/**
 * Precedence contract: `.kory.json` sidecar > variant heuristics > raw probe.
 * Field by field so a sidecar that renames an image still keeps the detected
 * base OS; `source` reports the strongest contributor.
 */
export function resolveTargetIdentity(input: ResolveTargetIdentityInput): ImageIdentity {
  const sidecar = input.sidecar ?? null;
  const heuristic = classifyImageHeuristic(input.filename, input.volumeLabel);
  const probe = input.probe ?? null;

  const probeName = typeof probe?.display_name === 'string' ? probe.display_name.trim() : '';
  const probeIcon = isOsIconId(probe?.icon_id) ? probe!.icon_id! : undefined;
  const probeFamily =
    probe?.os_family === 'linux' ||
    probe?.os_family === 'windows' ||
    probe?.os_family === 'macos' ||
    probe?.os_family === 'unknown'
      ? probe.os_family
      : undefined;

  const fallbackName = (() => {
    const base = (input.filename ?? '').replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '');
    return base.trim() || 'Unnamed image';
  })();

  const display_name =
    sidecar?.display_name || heuristic?.display_name || probeName || fallbackName;
  const icon_id = resolveOsIconId(
    sidecar?.icon_id ?? heuristic?.icon_id ?? probeIcon,
    heuristic?.os_family ?? probeFamily ?? probe?.os_family,
  );
  const os_family: ComputeOsFamily =
    heuristic?.os_family ??
    probeFamily ??
    (icon_id.startsWith('windows')
      ? 'windows'
      : icon_id === 'macos'
        ? 'macos'
        : icon_id === 'server' || icon_id === 'vm'
          ? 'unknown'
          : 'linux');
  const base_os = sidecar?.base_os || heuristic?.base_os || probe?.base_os || display_name;
  const gui_capable =
    sidecar?.gui_capable ?? heuristic?.gui_capable ?? probe?.gui_capable ?? os_family !== 'linux';

  const source: TargetIdentitySource = sidecar?.display_name
    ? 'sidecar'
    : heuristic
      ? 'heuristic'
      : probe
        ? 'probe'
        : 'heuristic';

  return { display_name, base_os, icon_id, os_family, gui_capable, source };
}

// ── Capacity ledger ─────────────────────────────────────────────────────────

export interface ResourceAmount {
  cpus: number;
  ram_mb: number;
}

export interface NodeCapacity {
  total: ResourceAmount;
  reserved: ResourceAmount;
  allocated: ResourceAmount;
  available: ResourceAmount;
}

// ── Node manifest ───────────────────────────────────────────────────────────

export interface NodeToolAvailability {
  osinfo_detect: boolean;
  virt_inspector: boolean;
  qemu_img: boolean;
  qemu_system: boolean;
  systemd_run: boolean;
}

export interface NodeManifest {
  protocol: number;
  node_id: string;
  name: string;
  host_os: ComputeOsFamily;
  host_os_name: string;
  icon_id: OsIconId;
  arch: string;
  capacity: NodeCapacity;
  kvm: {
    available: boolean;
    device_path: string;
    reason?: string | null;
  };
  targets: ComputeExecutionTarget[];
  health: 'ok' | 'degraded';
  tools: NodeToolAvailability;
  server_time: number;
}

// ── Machines ────────────────────────────────────────────────────────────────

export type MachineStatus = 'starting' | 'running' | 'stopped' | 'failed';
export type MachineWorkspaceMode = 'repo-synced' | 'scratch';

/**
 * `repo-synced` sessions may carry a repository checkout and are subject to
 * Koryphaios's worktree / Ghost Commit boundaries. `scratch` sessions are
 * computer-use or throwaway workloads and must never be presented as a synced
 * checkout.
 */
export const WORKSPACE_MODES: readonly MachineWorkspaceMode[] = ['repo-synced', 'scratch'];

export interface MachineRecord {
  id: string;
  node_id: string;
  target_id: string;
  status: MachineStatus;
  cpus: number;
  ram_mb: number;
  ttl_sec: number;
  gui: boolean;
  workspace_mode: MachineWorkspaceMode;
  isolation: IsolationBadge;
  created_at: number;
  expires_at: number;
  overlay_path?: string | null;
  pid?: number | null;
  error?: string | null;
}

export interface CreateMachineRequest {
  target_id: string;
  cpus: number;
  ram_mb: number;
  ttl_sec?: number;
  gui?: boolean;
  workspace_mode?: MachineWorkspaceMode;
  session_id?: string;
}

export type MachineRejectReason =
  | 'insufficient_capacity'
  | 'kvm_unavailable'
  | 'target_unavailable'
  | 'invalid_request'
  | 'not_found';

export interface MachineErrorBody {
  ok: false;
  error: string;
  reason: MachineRejectReason;
  requested?: ResourceAmount;
  available?: ResourceAmount;
  capacity?: NodeCapacity;
}

export interface MachineExecRequest {
  command: string;
  args?: string[];
  cwd?: string;
  timeout_ms?: number;
}

export interface MachineExecResult {
  exit_code: number | null;
  stdout: string;
  stderr: string;
  timed_out: boolean;
}

// ── Pairing / enrollment ────────────────────────────────────────────────────

export interface NodePairRequest {
  token: string;
  client_name?: string;
}

export interface NodePairResponse {
  client_id: string;
  bearer: string;
  node_id: string;
  node_name: string;
  protocol: number;
}

export interface NodeInvite {
  token: string;
  connect_url: string;
  expires_at: number;
  setup_command: string;
  agent_prompt: string;
}

export interface NodeEnrollRequest {
  invite: string;
  name: string;
  bearer: string;
  port?: number;
  manifest: NodeManifest;
}

export interface PairedNodeRecord {
  id: string;
  name: string;
  host: string;
  port: number;
  bearer: string;
  added_at: number;
  last_seen_at?: number | null;
}

/** What the GUI and CLI see for a node. Never includes the bearer. */
export interface ComputeNodeSummary {
  id: string;
  name: string;
  host: string;
  port: number;
  is_local: boolean;
  online: boolean;
  authentication_required?: boolean;
  error?: string | null;
  manifest: NodeManifest | null;
  added_at?: number;
  last_seen_at?: number | null;
}

export interface DiscoveredNode {
  name: string;
  host: string;
  port: number;
  node_id: string;
  os?: string;
}

// ── WebSocket stream protocol ───────────────────────────────────────────────

export type MachineStreamClientMessage =
  | { type: 'exec'; id: string; command: string; args?: string[]; cwd?: string }
  | { type: 'status' }
  | { type: 'ping' };

export type MachineStreamServerMessage =
  | { type: 'status'; machine: MachineRecord }
  | { type: 'exec.stdout'; id: string; data: string }
  | { type: 'exec.stderr'; id: string; data: string }
  | { type: 'exec.exit'; id: string; code: number | null }
  | { type: 'error'; error: string }
  | { type: 'pong' };

// ── Setup prompt / command generation ───────────────────────────────────────

export type SetupTargetOs = 'linux' | 'macos' | 'windows';

export const KORYPHAIOS_REPO_URL = 'https://github.com/Sylorlabs/Koryphaios.git';

export function buildNodeSetupCommand(
  targetOs: SetupTargetOs,
  options: { connectUrl?: string; inviteToken?: string } = {},
): string {
  const clone = `git clone --depth 1 ${KORYPHAIOS_REPO_URL}`;
  const flags = [
    options.connectUrl ? `--connect ${options.connectUrl}` : '',
    options.inviteToken ? `--invite ${options.inviteToken}` : '',
  ]
    .filter(Boolean)
    .join(' ');
  const start = `bun run koryphaios-node start${flags ? ` ${flags}` : ''}`;
  if (targetOs === 'windows') {
    const dir = '%TEMP%\\koryphaios';
    return `where bun >nul 2>nul || powershell -c "irm bun.sh/install.ps1 | iex" && ${clone} "${dir}" && cd /d "${dir}" && bun install && ${start}`;
  }
  const dir = '/tmp/koryphaios';
  return `command -v bun >/dev/null || curl -fsSL https://bun.sh/install | bash; export PATH="$HOME/.bun/bin:$PATH"; ${clone} ${dir} && cd ${dir} && bun install && ${start}`;
}

export function buildNodeSetupPrompt(
  targetOs: SetupTargetOs,
  options: { connectUrl?: string; inviteToken?: string } = {},
): string {
  const command = buildNodeSetupCommand(targetOs, options);
  const osName = targetOs === 'windows' ? 'Windows' : targetOs === 'macos' ? 'macOS' : 'Linux';
  return [
    `Set up this ${osName} machine as a Koryphaios compute node.`,
    '',
    'Do this on the machine you are running on:',
    '1. Install Bun if it is not already installed.',
    '2. Run exactly this command from any writable directory:',
    `   ${command}`,
    '3. Wait for the line "koryphaios-node ready" and report the node name, LAN host and port it prints.',
    '4. Leave the process running. Do not open firewall ports other than the node port on the LAN.',
    '',
    'Rules:',
    '- Do not edit or delete any files under ~/.koryphaios/images or /var/lib/koryphaios/images.',
    '- Do not change existing VM images. The daemon only creates ephemeral copies.',
    '- If the command fails, report the exact error text. Do not substitute another tool.',
    targetOs === 'linux'
      ? '- Linux may report a cgroup target when systemd-run is present. A shared hard CPU/RAM limit is not verified; usable controllers and permissions depend on the host.'
      : '- This host uses process targets without enforced hard CPU/RAM limits.',
    '- A distribution icon identifies its OS, not tested installation compatibility. VMs are optional Linux KVM/QEMU image targets; guest agent execution is not available.',
    ...(options.inviteToken
      ? ['', 'The one-time invite below expires in 15 minutes. Use it only for this setup.']
      : []),
  ].join('\n');
}

export function isSetupTargetOs(value: unknown): value is SetupTargetOs {
  return value === 'linux' || value === 'macos' || value === 'windows';
}

export function machineRejectStatus(reason: MachineRejectReason): number {
  if (reason === 'insufficient_capacity') return 409;
  if (reason === 'kvm_unavailable' || reason === 'target_unavailable') return 409;
  if (reason === 'not_found') return 404;
  return 400;
}
