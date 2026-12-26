import { existsSync, readFileSync } from 'node:fs';
import { cpus as osCpus, hostname, totalmem } from 'node:os';
import { spawnSync } from 'node:child_process';
import {
  buildNodeSetupCommand,
  buildNodeSetupPrompt,
  COMPUTE_NODE_DEFAULT_PORT,
  COMPUTE_NODE_DEFAULT_RESERVE_CPUS,
  COMPUTE_NODE_DEFAULT_RESERVE_RAM_MB,
  COMPUTE_NODE_PROTOCOL_VERSION,
  isSetupTargetOs,
  isolationForKind,
  parseTargetSidecar,
  resolveOsIconId,
  type ComputeNodeSummary,
  type ComputeOsFamily,
  type CreateMachineRequest,
  type DiscoveredNode,
  type ComputeExecutionTarget,
  type MachineExecRequest,
  type MachineExecResult,
  type MachineRecord,
  type NodeCapacity,
  type NodeEnrollRequest,
  type NodeInvite,
  type NodeManifest,
  type OsIconId,
  type PairedNodeRecord,
  type SetupTargetOs,
  type TargetSidecar,
} from '@koryphaios/shared';
import { isLinux, isMac, isWindows } from '../runtime/platform';
import {
  createRemoteMachine,
  deleteRemoteMachine,
  execRemoteMachine,
  fetchNodeManifest,
  listRemoteMachines,
  NodeClientError,
  overrideRemoteTarget,
  pairRemoteNode,
  registerRemoteImage,
  type NodeFetchOptions,
} from './client';
import { localLanIpv4, browseComputeNodes } from './mdns-browse';
import { ComputeNodeStore } from './store';

interface HostOsProbe {
  family: ComputeOsFamily;
  name: string;
  icon_id: OsIconId;
}

function parseOsRelease(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    )
      value = value.slice(1, -1);
    out[trimmed.slice(0, eq).trim()] = value;
  }
  return out;
}

const LINUX_ICONS: Record<string, OsIconId> = {
  cachyos: 'cachyos',
  arch: 'arch',
  archarm: 'arch',
  debian: 'debian',
  ubuntu: 'ubuntu',
  fedora: 'fedora',
  nixos: 'nixos',
  alpine: 'alpine',
};

export function probeBackendHostOs(): HostOsProbe {
  if (isLinux()) {
    try {
      const release = parseOsRelease(readFileSync('/etc/os-release', 'utf-8'));
      const id = (release.ID ?? '').toLowerCase();
      const like = (release.ID_LIKE ?? '').toLowerCase().split(/\s+/);
      const icon =
        LINUX_ICONS[id] ??
        (like.map((entry) => LINUX_ICONS[entry]).find(Boolean) as OsIconId | undefined) ??
        'linux';
      return {
        family: 'linux',
        name: release.PRETTY_NAME || release.NAME || 'Linux',
        icon_id: icon,
      };
    } catch {
      return { family: 'linux', name: 'Linux', icon_id: 'linux' };
    }
  }
  if (isMac()) {
    try {
      const result = spawnSync('sw_vers', ['-productVersion'], {
        encoding: 'utf-8',
        timeout: 3000,
      });
      const version = result.status === 0 ? result.stdout.trim() : '';
      return { family: 'macos', name: version ? `macOS ${version}` : 'macOS', icon_id: 'macos' };
    } catch {
      return { family: 'macos', name: 'macOS', icon_id: 'macos' };
    }
  }
  if (isWindows()) {
    return { family: 'windows', name: 'Windows', icon_id: 'windows11' };
  }
  return { family: 'unknown', name: 'Unknown OS', icon_id: 'server' };
}

export function localHostCapacity(): NodeCapacity {
  const totalRamMb = Math.max(256, Math.floor(totalmem() / (1024 * 1024)));
  const totalCpus = Math.max(1, osCpus().length);
  const reserved = {
    cpus: Math.min(COMPUTE_NODE_DEFAULT_RESERVE_CPUS, Math.max(0, totalCpus - 1)),
    ram_mb: Math.min(COMPUTE_NODE_DEFAULT_RESERVE_RAM_MB, Math.floor(totalRamMb / 2)),
  };
  return {
    total: { cpus: totalCpus, ram_mb: totalRamMb },
    reserved,
    allocated: { cpus: 0, ram_mb: 0 },
    available: {
      cpus: Math.max(0, totalCpus - reserved.cpus),
      ram_mb: Math.max(0, totalRamMb - reserved.ram_mb),
    },
  };
}

export function localNodeSummary(clock: () => number = () => Date.now()): ComputeNodeSummary {
  const os = probeBackendHostOs();
  const capacity = localHostCapacity();
  const kind = 'host_process' as const;
  const target: ComputeExecutionTarget = {
    id: 'local:host',
    node_id: 'local',
    display_name: 'This Machine',
    kind,
    isolation: isolationForKind(kind),
    os_family: os.family,
    icon_id: resolveOsIconId(undefined, os.family),
    base_os: os.name,
    backend: 'host_process',
    gui_capable: isMac() || isWindows(),
    min_ram_mb: 512,
    default_ram_mb: 2048,
    default_cpus: 2,
    available: true,
    unavailable_reason: null,
    boot_estimate_sec: 0,
    image_path: null,
    source: 'host',
  };
  const kvmDevice = '/dev/kvm';
  const kvmAvailable = isLinux() && existsSync(kvmDevice);
  const manifest: NodeManifest = {
    protocol: COMPUTE_NODE_PROTOCOL_VERSION,
    node_id: 'local',
    name: hostname() || 'This Machine',
    host_os: os.family,
    host_os_name: os.name,
    icon_id: resolveOsIconId(undefined, os.family),
    arch: process.arch,
    capacity,
    kvm: {
      available: kvmAvailable,
      device_path: kvmDevice,
      ...(kvmAvailable ? {} : { reason: `KVM (${kvmDevice}) is not available on this host` }),
    },
    targets: [target],
    health: 'ok',
    tools: {
      osinfo_detect: false,
      virt_inspector: false,
      qemu_img: false,
      qemu_system: false,
      systemd_run: false,
    },
    server_time: clock(),
  };
  return {
    id: 'local',
    name: manifest.name,
    host: '127.0.0.1',
    port: 0,
    is_local: true,
    online: true,
    error: null,
    manifest,
    last_seen_at: clock(),
  };
}

function normalizeRemoteHost(host: string): string {
  let value = host.trim();
  if (value.startsWith('::ffff:')) value = value.slice(7);
  if (value === '::1' || value === '') value = '127.0.0.1';
  return value;
}

function validHost(host: unknown): host is string {
  if (typeof host !== 'string') return false;
  const trimmed = host.trim();
  if (!trimmed || trimmed.length > 255) return false;
  if (/[\s/@?#]/.test(trimmed)) return false;
  return true;
}

function validPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port > 0 && port <= 65535;
}

export interface ComputeNodeServiceOptions {
  store?: ComputeNodeStore;
  clock?: () => number;
  fetch?: typeof fetch;
  browse?: (options?: { timeoutMs?: number }) => Promise<DiscoveredNode[]>;
  hostOs?: HostOsProbe;
  lanIp?: string;
}

/**
 * Backend control plane for paired koryphaios-node daemons. The GUI and CLI
 * both call these methods through `/api/compute-nodes`.
 */
export class ComputeNodeService {
  private storeInstance: ComputeNodeStore | null = null;
  private readonly manifestCache = new Map<string, NodeManifest>();
  private readonly clock: () => number;
  private readonly fetchImpl?: typeof fetch;
  private readonly browse: (options?: { timeoutMs?: number }) => Promise<DiscoveredNode[]>;

  constructor(private readonly options: ComputeNodeServiceOptions = {}) {
    this.clock = options.clock ?? (() => Date.now());
    this.fetchImpl = options.fetch;
    this.browse = options.browse ?? browseComputeNodes;
  }

  private get store(): ComputeNodeStore {
    if (!this.storeInstance) {
      this.storeInstance = this.options.store ?? new ComputeNodeStore({ clock: this.clock });
    }
    return this.storeInstance;
  }

  private fetchOptions(): NodeFetchOptions {
    return { ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}) };
  }

  private summarize(
    node: PairedNodeRecord,
    manifest: NodeManifest | null,
    online: boolean,
    error?: string | null,
  ): ComputeNodeSummary {
    return {
      id: node.id,
      name: manifest?.name || node.name,
      host: node.host,
      port: node.port,
      is_local: false,
      online,
      error: error ?? null,
      manifest,
      added_at: node.added_at,
      last_seen_at: node.last_seen_at ?? null,
    };
  }

  local(): ComputeNodeSummary {
    return localNodeSummary(this.clock);
  }

  async listNodes(options: { refresh?: boolean } = {}): Promise<ComputeNodeSummary[]> {
    const local = this.local();
    const paired = this.store.listNodes();
    const summaries = await Promise.all(
      paired.map(async (node) => {
        if (options.refresh === false) {
          return this.summarize(node, this.manifestCache.get(node.id) ?? null, true);
        }
        try {
          const manifest = await fetchNodeManifest(node, this.fetchOptions());
          this.manifestCache.set(node.id, manifest);
          this.store.touchNode(node.id, this.clock());
          return this.summarize(node, manifest, true);
        } catch (error) {
          const cached = this.manifestCache.get(node.id) ?? null;
          return this.summarize(
            node,
            cached,
            false,
            error instanceof Error ? error.message : String(error),
          );
        }
      }),
    );
    return [local, ...summaries];
  }

  async discover(timeoutMs?: number): Promise<DiscoveredNode[]> {
    const nodes = await this.browse(timeoutMs ? { timeoutMs } : undefined);
    return nodes.filter((node) => node && typeof node.host === 'string' && node.port > 0);
  }

  createInvite(targetOs: SetupTargetOs = 'linux'): NodeInvite {
    if (!isSetupTargetOs(targetOs)) targetOs = 'linux';
    const issued = this.store.createInvite();
    const connectUrl =
      process.env.KORYPHAIOS_NODE_CONNECT_URL?.trim() ||
      `http://${this.options.lanIp ?? localLanIpv4()}:${Number(process.env.KORYPHAIOS_PORT ?? 3001) || 3001}`;
    const options = { connectUrl, inviteToken: issued.token };
    return {
      token: issued.token,
      connect_url: connectUrl,
      expires_at: issued.expires_at,
      setup_command: buildNodeSetupCommand(targetOs, options),
      agent_prompt: buildNodeSetupPrompt(targetOs, options),
    };
  }

  setupPrompt(
    targetOs: SetupTargetOs = 'linux',
    inviteToken?: string,
  ): {
    target_os: SetupTargetOs;
    command: string;
    prompt: string;
  } {
    if (!isSetupTargetOs(targetOs)) targetOs = 'linux';
    const connectUrl =
      process.env.KORYPHAIOS_NODE_CONNECT_URL?.trim() ||
      `http://${this.options.lanIp ?? localLanIpv4()}:${Number(process.env.KORYPHAIOS_PORT ?? 3001) || 3001}`;
    const options = inviteToken ? { connectUrl, inviteToken } : { connectUrl };
    return {
      target_os: targetOs,
      command: buildNodeSetupCommand(targetOs, options),
      prompt: buildNodeSetupPrompt(targetOs, options),
    };
  }

  async enroll(input: {
    body: Partial<NodeEnrollRequest>;
    host: string;
  }): Promise<ComputeNodeSummary> {
    const { body } = input;
    if (typeof body.invite !== 'string' || body.invite.length < 8) {
      throw new NodeClientError(400, { ok: false, error: 'Enrollment requires an invite token' });
    }
    if (typeof body.bearer !== 'string' || body.bearer.length < 16) {
      throw new NodeClientError(400, { ok: false, error: 'Enrollment requires a bearer token' });
    }
    const manifest = body.manifest as NodeManifest | undefined;
    if (
      !manifest ||
      typeof manifest !== 'object' ||
      typeof manifest.node_id !== 'string' ||
      !manifest.node_id ||
      typeof manifest.name !== 'string' ||
      !Array.isArray(manifest.targets) ||
      typeof manifest.capacity !== 'object' ||
      typeof manifest.kvm !== 'object'
    ) {
      throw new NodeClientError(400, { ok: false, error: 'Enrollment requires a node manifest' });
    }
    if (manifest.node_id === 'local') {
      throw new NodeClientError(400, { ok: false, error: 'Reserved node id' });
    }
    const consumed = this.store.consumeInvite(body.invite);
    if (!consumed.ok) throw new NodeClientError(401, { ok: false, error: consumed.error });
    const now = this.clock();
    const name =
      (typeof body.name === 'string' && body.name.trim().slice(0, 80)) ||
      manifest.name.trim().slice(0, 80) ||
      'Compute node';
    const record: PairedNodeRecord = {
      id: manifest.node_id,
      name,
      host: normalizeRemoteHost(input.host),
      port: validPort(body.port) ? body.port : COMPUTE_NODE_DEFAULT_PORT,
      bearer: body.bearer,
      added_at: now,
      last_seen_at: now,
    };
    this.store.upsertNode(record);
    this.manifestCache.set(record.id, { ...manifest, name });
    return this.summarize(record, { ...manifest, name }, true);
  }

  async pair(input: {
    host: unknown;
    port: unknown;
    token: unknown;
    client_name?: unknown;
    name?: unknown;
  }): Promise<ComputeNodeSummary> {
    if (!validHost(input.host)) {
      throw new NodeClientError(400, { ok: false, error: 'Provide a node host (IP or hostname)' });
    }
    const port = typeof input.port === 'undefined' ? COMPUTE_NODE_DEFAULT_PORT : input.port;
    if (!validPort(port)) {
      throw new NodeClientError(400, {
        ok: false,
        error: 'port must be an integer from 1 to 65535',
      });
    }
    if (typeof input.token !== 'string' || input.token.trim().length < 16) {
      throw new NodeClientError(400, { ok: false, error: 'Provide the one-time pairing token' });
    }
    const paired = await pairRemoteNode(
      {
        host: input.host.trim(),
        port,
        token: input.token.trim(),
        ...(typeof input.client_name === 'string' ? { clientName: input.client_name } : {}),
      },
      this.fetchOptions(),
    );
    const record: PairedNodeRecord = {
      id: paired.node_id,
      name:
        (typeof input.name === 'string' && input.name.trim().slice(0, 80)) ||
        paired.node_name ||
        'Compute node',
      host: input.host.trim(),
      port,
      bearer: paired.bearer,
      added_at: this.clock(),
      last_seen_at: this.clock(),
    };
    let manifest: NodeManifest | null = null;
    try {
      manifest = await fetchNodeManifest(record, this.fetchOptions());
      this.manifestCache.set(record.id, manifest);
    } catch {
      // Pairing succeeded; the manifest refresh is retried on next list.
      manifest = null;
    }
    this.store.upsertNode(record);
    return this.summarize(record, manifest, true);
  }

  removeNode(id: string): { removed: string } {
    if (id === 'local') {
      throw new NodeClientError(400, { ok: false, error: 'This Machine cannot be removed' });
    }
    const removed = this.store.removeNode(id);
    if (!removed) throw new NodeClientError(404, { ok: false, error: `Unknown node: ${id}` });
    this.manifestCache.delete(id);
    return { removed: id };
  }

  private requirePairedNode(id: string): PairedNodeRecord {
    if (id === 'local') {
      throw new NodeClientError(400, {
        ok: false,
        error: 'This Machine is local execution; it does not need a remote node',
      });
    }
    const node = this.store.getNode(id);
    if (!node) throw new NodeClientError(404, { ok: false, error: `Unknown node: ${id}` });
    return node;
  }

  async inspect(id: string): Promise<{
    node: ComputeNodeSummary;
    manifest: NodeManifest;
    capacity: NodeCapacity;
    targets: ComputeExecutionTarget[];
  }> {
    if (id === 'local' || !id) {
      const local = this.local();
      return {
        node: local,
        manifest: local.manifest!,
        capacity: local.manifest!.capacity,
        targets: local.manifest!.targets,
      };
    }
    const node = this.requirePairedNode(id);
    try {
      const manifest = await fetchNodeManifest(node, this.fetchOptions());
      this.manifestCache.set(node.id, manifest);
      this.store.touchNode(node.id, this.clock());
      const record = { ...node, last_seen_at: this.clock() };
      return {
        node: this.summarize(record, manifest, true),
        manifest,
        capacity: manifest.capacity,
        targets: manifest.targets,
      };
    } catch (error) {
      throw new NodeClientError(503, {
        ok: false,
        error: error instanceof Error ? error.message : 'Node unreachable',
      });
    }
  }

  async listMachines(nodeId?: string): Promise<{
    machines: MachineRecord[];
    capacity?: NodeCapacity;
    errors: Array<{ node_id: string; error: string }>;
  }> {
    const errors: Array<{ node_id: string; error: string }> = [];
    if (nodeId === 'local') return { machines: [], errors };
    const nodes = nodeId ? [this.requirePairedNode(nodeId)] : this.store.listNodes();
    const machines: MachineRecord[] = [];
    let capacity: NodeCapacity | undefined;
    for (const node of nodes) {
      try {
        const result = await listRemoteMachines(node, this.fetchOptions());
        machines.push(...result.machines);
        if (nodeId) capacity = result.capacity;
      } catch (error) {
        errors.push({
          node_id: node.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return { machines, ...(capacity ? { capacity } : {}), errors };
  }

  async createMachine(
    body: Partial<CreateMachineRequest> & { node_id?: unknown },
  ): Promise<{ machine: MachineRecord; capacity: NodeCapacity }> {
    const nodeId = typeof body.node_id === 'string' ? body.node_id : '';
    if (!nodeId) throw new NodeClientError(400, { ok: false, error: 'node_id is required' });
    const node = this.requirePairedNode(nodeId);
    const request: Partial<CreateMachineRequest> = {
      target_id: typeof body.target_id === 'string' ? body.target_id : '',
      cpus: typeof body.cpus === 'number' ? body.cpus : Number.NaN,
      ram_mb: typeof body.ram_mb === 'number' ? body.ram_mb : Number.NaN,
      ...(typeof body.ttl_sec === 'number' ? { ttl_sec: body.ttl_sec } : {}),
      ...(typeof body.gui === 'boolean' ? { gui: body.gui } : {}),
      ...(body.workspace_mode === 'repo-synced' || body.workspace_mode === 'scratch'
        ? { workspace_mode: body.workspace_mode }
        : {}),
      ...(typeof body.session_id === 'string' ? { session_id: body.session_id } : {}),
    };
    return createRemoteMachine(node, request, this.fetchOptions());
  }

  async destroyMachine(
    nodeId: string,
    machineId: string,
  ): Promise<{ machine: MachineRecord; capacity: NodeCapacity }> {
    const node = this.requirePairedNode(nodeId);
    return deleteRemoteMachine(node, machineId, this.fetchOptions());
  }

  async execMachine(
    nodeId: string,
    machineId: string,
    request: Partial<MachineExecRequest>,
  ): Promise<MachineExecResult> {
    const node = this.requirePairedNode(nodeId);
    return execRemoteMachine(node, machineId, request, this.fetchOptions());
  }

  async overrideTarget(
    nodeId: string,
    targetId: string,
    patch: TargetSidecar,
  ): Promise<{ target: ComputeExecutionTarget; manifest: NodeManifest | null }> {
    const node = this.requirePairedNode(nodeId);
    const clean: TargetSidecar = parseTargetSidecar(patch) ?? {};
    const target = await overrideRemoteTarget(node, targetId, clean, this.fetchOptions());
    let manifest: NodeManifest | null = null;
    try {
      manifest = await fetchNodeManifest(node, this.fetchOptions());
      this.manifestCache.set(node.id, manifest);
    } catch {
      manifest = null;
    }
    return { target, manifest };
  }

  async registerImage(
    nodeId: string,
    input: { path: string; display_name?: string; icon_id?: string; base_os?: string },
  ): Promise<{ target: ComputeExecutionTarget; manifest: NodeManifest | null }> {
    const node = this.requirePairedNode(nodeId);
    const path = typeof input.path === 'string' ? input.path.trim() : '';
    if (!path) throw new NodeClientError(400, { ok: false, error: 'path is required' });
    const patch: TargetSidecar = parseTargetSidecar(input) ?? {};
    const target = await registerRemoteImage(node, { path, ...patch }, this.fetchOptions());
    let manifest: NodeManifest | null = null;
    try {
      manifest = await fetchNodeManifest(node, this.fetchOptions());
      this.manifestCache.set(node.id, manifest);
    } catch {
      manifest = null;
    }
    return { target, manifest };
  }
}

export const computeNodeService = new ComputeNodeService();
