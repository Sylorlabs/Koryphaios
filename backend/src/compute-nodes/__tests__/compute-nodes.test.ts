import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  classifyImageHeuristic,
  COMPUTE_NODE_MDNS_SERVICE,
  decodeDnsPacket,
  buildMdnsAnnouncement,
  parseServiceAnnouncements,
  resolveOsIconId,
  resolveTargetIdentity,
  type MachineRecord,
  type NodeManifest,
} from '@koryphaios/shared';
import { ResourceLedger } from '../../../../node-daemon/src/ledger';
import {
  startNodeServer,
  type NodeServerOptions,
  type RunningNodeServer,
} from '../../../../node-daemon/src/server';
import type { CommandRunner, RunSyncResult } from '../../../../node-daemon/src/runner';
import { ComputeNodeService, localNodeSummary } from '../service';
import { ComputeNodeStore } from '../store';
import * as hostOs from '../../runtime/platform';

it('uses the detected distro icon on the local compute host and its execution target', () => {
  const probe = spyOn(hostOs, 'probeHostIdentity').mockReturnValue({
    family: 'linux',
    name: 'Linux Mint',
    icon_id: 'linuxmint',
  });
  try {
    const manifest = localNodeSummary().manifest!;
    expect(manifest.icon_id).toBe('linuxmint');
    expect(manifest.targets[0]?.icon_id).toBe('linuxmint');
  } finally {
    probe.mockRestore();
  }
});

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    try {
      await cleanup?.();
    } catch {
      /* best-effort cleanup */
    }
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface FakeRunner extends CommandRunner {
  calls: Array<{ command: string; args: string[] }>;
  spawns: Array<{ command: string; args: string[] }>;
  killed: string[];
  removed: string[];
}

function makeRunner(options: { kvmPresent?: boolean } = {}): FakeRunner {
  const calls: Array<{ command: string; args: string[] }> = [];
  const spawns: Array<{ command: string; args: string[] }> = [];
  const killed: string[] = [];
  const removed: string[] = [];
  const tools = [
    'osinfo-detect',
    'virt-inspector',
    'qemu-img',
    'qemu-system-x86_64',
    'systemd-run',
    'blkid',
  ];
  const runner: FakeRunner = {
    calls,
    spawns,
    killed,
    removed,
    runSync(command, args): RunSyncResult {
      calls.push({ command, args });
      if (command === 'qemu-img') return { status: 0, stdout: '', stderr: '' };
      if (command === 'blkid') return { status: 0, stdout: '', stderr: '' };
      return { status: 1, stdout: '', stderr: 'not available' };
    },
    spawn(command, args, spawnOptions = {}) {
      spawns.push({ command, args });
      let resolveExit: (code: number | null) => void = () => undefined;
      const exited = new Promise<number | null>((resolve) => {
        resolveExit = resolve;
      });
      const exitCallbacks: Array<(code: number | null) => void> = [];
      let settled = false;
      const finish = (code: number | null): void => {
        if (settled) return;
        settled = true;
        resolveExit(code);
        for (const callback of exitCallbacks) callback(code);
      };
      if (command === 'qemu-system-x86_64') {
        // Keep the VM alive until it is killed, mirroring a real qemu process.
      } else {
        queueMicrotask(() => {
          // Emulate the final command (handling `systemd-run ... -- cmd args`).
          const marker = args.indexOf('--');
          const commandLine = marker >= 0 ? args.slice(marker + 1) : [command, ...args];
          spawnOptions.onStdout?.(`${commandLine.slice(1).join(' ')}\n`);
          finish(0);
        });
      }
      return {
        pid: command === 'qemu-system-x86_64' ? 4242 : 4343,
        kill() {
          killed.push(command);
          queueMicrotask(() => finish(0));
        },
        onExit(callback) {
          if (settled) callback(null);
          else exitCallbacks.push(callback);
        },
        exited,
      };
    },
    which(name) {
      return tools.includes(name) ? `/usr/bin/${name}` : null;
    },
    pathExists(path) {
      if (path === '/dev/kvm') return options.kvmPresent !== false;
      try {
        return readFileSync(path) !== null;
      } catch {
        return false;
      }
    },
    readText(path) {
      try {
        return readFileSync(path, 'utf-8');
      } catch {
        return null;
      }
    },
    removePath(path) {
      removed.push(path);
    },
  };
  return runner;
}

function makeImageDir(): string {
  const dir = tempDir('kory-node-images-');
  writeFileSync(join(dir, 'cachyos-desktop.qcow2'), 'fake image');
  writeFileSync(
    join(dir, 'cachyos-desktop.kory.json'),
    JSON.stringify({
      display_name: 'CachyOS Dev',
      base_os: 'CachyOS Linux',
      icon_id: 'cachyos',
      default_cpus: 4,
      default_ram_mb: 8192,
      gui_capable: true,
    }),
  );
  writeFileSync(join(dir, 'debian-13-nocloud-amd64.qcow2'), 'fake image');
  writeFileSync(join(dir, 'tiny11.iso'), 'fake iso');
  return dir;
}

async function startTestNode(overrides: Partial<NodeServerOptions> = {}): Promise<{
  running: RunningNodeServer;
  runner: FakeRunner;
  imageDir: string;
  stateDir: string;
  nowRef: { value: number };
}> {
  const stateDir = tempDir('kory-node-state-');
  const imageDir = makeImageDir();
  const runner = overrides.runner ? (overrides.runner as FakeRunner) : makeRunner();
  const nowRef = { value: 1_700_000_000_000 };
  const running = await startNodeServer({
    port: 0,
    host: '127.0.0.1',
    name: 'ROG G713PV',
    stateDir,
    imageDirs: [imageDir],
    nodeId: 'node-test',
    hostOs: { family: 'linux', name: 'CachyOS Linux', icon_id: 'cachyos', arch: 'x64' },
    totalCpus: 8,
    totalRamMb: 16384,
    reservedCpus: 2,
    reservedRamMb: 2048,
    kvm: { available: true, device_path: '/dev/kvm' },
    tools: {
      osinfo_detect: true,
      virt_inspector: true,
      qemu_img: true,
      qemu_system: true,
      systemd_run: true,
    },
    clock: () => nowRef.value,
    timers: false,
    enableMdns: false,
    runner,
    ...overrides,
  });
  cleanups.push(() => running.stop());
  return { running, runner, imageDir, stateDir, nowRef };
}

async function callNode(
  running: RunningNodeServer,
  path: string,
  options: { method?: string; body?: unknown; token?: string } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(`${running.url}${path}`, {
    method: options.method ?? 'GET',
    headers: {
      accept: 'application/json',
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  return {
    status: response.status,
    json: (await response.json()) as Record<string, unknown>,
  };
}

async function pairForBearer(running: RunningNodeServer): Promise<string> {
  const issued = running.issuePairingToken();
  const paired = await callNode(running, '/pair', {
    method: 'POST',
    body: { token: issued.token, client_name: 'test client' },
  });
  expect(paired.status).toBe(200);
  const data = paired.json.data as { bearer: string };
  return data.bearer;
}

describe('compute node shared contract', () => {
  it('resolves target identity: sidecar > variant heuristic > raw probe', () => {
    const sidecarWins = resolveTargetIdentity({
      filename: 'tiny11.iso',
      sidecar: { display_name: 'My Windows Lab', icon_id: 'windows10' },
      probe: { display_name: 'Raw Probe OS', os_family: 'linux' },
    });
    expect(sidecarWins.display_name).toBe('My Windows Lab');
    expect(sidecarWins.icon_id).toBe('windows10');
    expect(sidecarWins.source).toBe('sidecar');

    const heuristicWins = resolveTargetIdentity({
      filename: 'tiny11.iso',
      probe: { display_name: 'Windows 11', base_os: 'Windows 11', os_family: 'windows' },
    });
    expect(heuristicWins.display_name).toBe('Tiny 11');
    expect(heuristicWins.icon_id).toBe('windows11');
    expect(heuristicWins.source).toBe('heuristic');

    const probeWins = resolveTargetIdentity({
      filename: 'unknown-disk.qcow2',
      probe: { display_name: 'Probe Distro', base_os: 'Probe Distro', os_family: 'linux' },
    });
    expect(probeWins.display_name).toBe('Probe Distro');
    expect(probeWins.source).toBe('probe');

    expect(classifyImageHeuristic('debian-13-nocloud-amd64.qcow2')?.display_name).toBe(
      'Debian 13 (NoCloud)',
    );
    expect(classifyImageHeuristic('debian-13-nocloud-amd64.qcow2')?.icon_id).toBe('debian');
    expect(classifyImageHeuristic('windows-ltsc.iso')?.display_name).toContain('LTSC');
    expect(classifyImageHeuristic('windows-ltsc.iso')?.icon_id).toBe('windows10');
    expect(classifyImageHeuristic('cachyos-desktop.iso')?.icon_id).toBe('cachyos');
  });

  it('resolves icons with exact id, then os family, then generic fallback', () => {
    expect(resolveOsIconId('debian', 'windows')).toBe('debian');
    expect(resolveOsIconId('not-real', 'windows')).toBe('windows11');
    expect(resolveOsIconId('not-real', 'linux')).toBe('linux');
    expect(resolveOsIconId('not-real', 'macos')).toBe('macos');
    expect(resolveOsIconId(null, null)).toBe('server');
  });

  it('resource ledger accounts for the host reserve and fails closed', () => {
    const ledger = new ResourceLedger({
      totalCpus: 8,
      totalRamMb: 8192,
      reservedCpus: 2,
      reservedRamMb: 2048,
    });
    expect(ledger.capacity()).toEqual({
      total: { cpus: 8, ram_mb: 8192 },
      reserved: { cpus: 2, ram_mb: 2048 },
      allocated: { cpus: 0, ram_mb: 0 },
      available: { cpus: 6, ram_mb: 6144 },
    });
    expect(ledger.allocate(4, 4096).ok).toBe(true);
    const rejected = ledger.allocate(3, 1024);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.reason).toBe('insufficient_capacity');
      expect(rejected.available).toEqual({ cpus: 2, ram_mb: 2048 });
    }
    // A rejected request must not mutate the allocation.
    expect(ledger.capacity().allocated).toEqual({ cpus: 4, ram_mb: 4096 });
    const ramRejected = ledger.allocate(1, 4096);
    expect(ramRejected.ok).toBe(false);
    if (!ramRejected.ok) expect(ramRejected.reason).toBe('insufficient_capacity');
    expect(ledger.allocate(0, 1024).ok).toBe(false);
    ledger.release(4, 4096);
    expect(ledger.capacity().available).toEqual({ cpus: 6, ram_mb: 6144 });
  });

  it('mDNS announcements round-trip through the shared DNS codec', () => {
    const packet = buildMdnsAnnouncement({
      instanceLabel: 'rog-g713pv',
      service: COMPUTE_NODE_MDNS_SERVICE,
      hostName: 'rog.local',
      port: 7777,
      txt: ['node_id=node-1', 'name=ROG G713PV', 'os=CachyOS Linux'],
      ipv4: '192.168.1.50',
    });
    const decoded = decodeDnsPacket(packet);
    const instances = parseServiceAnnouncements([decoded], COMPUTE_NODE_MDNS_SERVICE);
    expect(instances).toHaveLength(1);
    expect(instances[0]).toMatchObject({
      instanceLabel: 'rog-g713pv',
      hostName: 'rog.local',
      port: 7777,
      ipv4: ['192.168.1.50'],
    });
    expect(instances[0]!.txt.node_id).toBe('node-1');
    expect(instances[0]!.txt.name).toBe('ROG G713PV');
  });
});

describe('koryphaios-node daemon', () => {
  it('exposes manifest, host target, and OS/VM targets with detection precedence', async () => {
    const { running } = await startTestNode();
    const response = await callNode(running, '/node/manifest');
    expect(response.status).toBe(200);
    const manifest = response.json.data as NodeManifest;
    expect(manifest.protocol).toBe(1);
    expect(manifest.name).toBe('ROG G713PV');
    expect(manifest.host_os).toBe('linux');
    expect(manifest.icon_id).toBe('cachyos');
    expect(manifest.kvm.available).toBe(true);
    expect(manifest.capacity).toEqual({
      total: { cpus: 8, ram_mb: 16384 },
      reserved: { cpus: 2, ram_mb: 2048 },
      allocated: { cpus: 0, ram_mb: 0 },
      available: { cpus: 6, ram_mb: 14336 },
    });
    const host = manifest.targets.find((target) => target.id === 'host');
    expect(host).toMatchObject({
      kind: 'host_cgroup',
      isolation: 'host-cgroup',
      backend: 'host_cgroup',
      available: true,
      display_name: 'This Machine',
    });
    const names = manifest.targets.map((target) => target.display_name).sort();
    expect(names).toContain('CachyOS Dev');
    expect(names).toContain('Debian 13 (NoCloud)');
    expect(names).toContain('Tiny 11');
    const tiny = manifest.targets.find((target) => target.display_name === 'Tiny 11');
    expect(tiny?.icon_id).toBe('windows11');
    expect(tiny?.isolation).toBe('kvm-vm');
    const cachy = manifest.targets.find((target) => target.display_name === 'CachyOS Dev');
    expect(cachy).toMatchObject({
      icon_id: 'cachyos',
      source: 'sidecar',
      default_cpus: 4,
      default_ram_mb: 8192,
    });
  });

  it('allows unauthenticated manifest reads but refuses machine creation without a bearer', async () => {
    const { running } = await startTestNode();
    const unauth = await callNode(running, '/machines', {
      method: 'POST',
      body: { target_id: 'host', cpus: 1, ram_mb: 512 },
    });
    expect(unauth.status).toBe(401);
    expect(running.ledger.capacity().allocated).toEqual({ cpus: 0, ram_mb: 0 });
    const list = await callNode(running, '/machines');
    expect(list.status).toBe(401);
  });

  it('pairing tokens are single-use and expire', async () => {
    const { running, nowRef } = await startTestNode();
    const issued = running.issuePairingToken();
    const first = await callNode(running, '/pair', {
      method: 'POST',
      body: { token: issued.token, client_name: 'primary' },
    });
    expect(first.status).toBe(200);
    const data = first.json.data as { bearer: string; node_id: string; protocol: number };
    expect(data.node_id).toBe('node-test');
    expect(data.protocol).toBe(1);
    expect(data.bearer.startsWith('kory_node_')).toBe(true);

    const replay = await callNode(running, '/pair', {
      method: 'POST',
      body: { token: issued.token },
    });
    expect(replay.status).toBe(401);

    const expiring = running.issuePairingToken();
    nowRef.value += 11 * 60 * 1000;
    const expired = await callNode(running, '/pair', {
      method: 'POST',
      body: { token: expiring.token },
    });
    expect(expired.status).toBe(401);

    const capacity = await callNode(running, '/node/capacity', { token: data.bearer });
    expect(capacity.status).toBe(200);
    expect(capacity.json.data).toMatchObject({
      total: { cpus: 8, ram_mb: 16384 },
      reserved: { cpus: 2, ram_mb: 2048 },
    });
  });

  it('spawns host machines, reflects allocation, rejects over-allocation with 409, execs, and reaps TTL', async () => {
    const { running, runner, nowRef } = await startTestNode();
    const bearer = await pairForBearer(running);

    const created = await callNode(running, '/machines', {
      method: 'POST',
      token: bearer,
      body: { target_id: 'host', cpus: 4, ram_mb: 4096, ttl_sec: 60 },
    });
    expect(created.status).toBe(201);
    const machine = (created.json.data as { machine: MachineRecord }).machine;
    expect(machine.status).toBe('running');
    expect(machine.isolation).toBe('host-cgroup');
    expect(machine.workspace_mode).toBe('repo-synced');

    const capacityAfter = await callNode(running, '/node/capacity', { token: bearer });
    expect(capacityAfter.json.data).toMatchObject({
      allocated: { cpus: 4, ram_mb: 4096 },
      available: { cpus: 2, ram_mb: 10240 },
    });

    const over = await callNode(running, '/machines', {
      method: 'POST',
      token: bearer,
      body: { target_id: 'host', cpus: 3, ram_mb: 1024 },
    });
    expect(over.status).toBe(409);
    expect(over.json).toMatchObject({
      ok: false,
      reason: 'insufficient_capacity',
      requested: { cpus: 3, ram_mb: 1024 },
      available: { cpus: 2, ram_mb: 10240 },
    });
    expect(running.ledger.capacity().allocated).toEqual({ cpus: 4, ram_mb: 4096 });

    const exec = await callNode(running, `/machines/${machine.id}/exec`, {
      method: 'POST',
      token: bearer,
      body: { command: 'echo', args: ['hello'] },
    });
    expect(exec.status).toBe(200);
    expect(exec.json.data).toEqual({
      exit_code: 0,
      stdout: 'hello\n',
      stderr: '',
      timed_out: false,
    });
    // Host cgroup mode wraps execs with systemd-run CPUQuota + MemoryMax.
    const systemdSpawn = runner.spawns.find((spawn) => spawn.command === 'systemd-run');
    expect(systemdSpawn?.args).toContain('CPUQuota=400%');
    expect(systemdSpawn?.args).toContain('MemoryMax=4096M');

    // TTL expiry returns CPU/RAM to the ledger.
    nowRef.value += 61_000;
    expect(running.machines.reapExpired()).toEqual([machine.id]);
    const afterReap = await callNode(running, '/machines', { token: bearer });
    const listed = (afterReap.json.data as { machines: MachineRecord[]; capacity: unknown })
      .machines;
    expect(listed.find((entry) => entry.id === machine.id)?.status).toBe('stopped');
    expect(running.ledger.capacity().allocated).toEqual({ cpus: 0, ram_mb: 0 });

    const del = await callNode(running, `/machines/${machine.id}`, {
      method: 'DELETE',
      token: bearer,
    });
    expect(del.status).toBe(200);
    expect((del.json.data as { machine: MachineRecord }).machine.status).toBe('stopped');
  });

  it('creates copy-on-write VM overlays and deletes them on stop; rejects VMs without KVM', async () => {
    const { running, runner } = await startTestNode();
    const bearer = await pairForBearer(running);
    const manifest = (await callNode(running, '/node/manifest')).json.data as NodeManifest;
    const tiny = manifest.targets.find((target) => target.display_name === 'Tiny 11');
    expect(tiny?.image_path).toContain('tiny11.iso');

    const created = await callNode(running, '/machines', {
      method: 'POST',
      token: bearer,
      body: { target_id: tiny!.id, cpus: 2, ram_mb: 2048, ttl_sec: 120, gui: true },
    });
    expect(created.status).toBe(201);
    const machine = (created.json.data as { machine: MachineRecord }).machine;
    expect(machine.isolation).toBe('kvm-vm');
    expect(machine.pid).toBe(4242);
    expect(machine.overlay_path).toContain(machine.id);
    expect(machine.overlay_path).toMatch(/\.qcow2$/);

    const qemuImg = runner.calls.find((call) => call.command === 'qemu-img');
    expect(qemuImg?.args.slice(0, 4)).toEqual(['create', '-f', 'qcow2', '-F']);
    expect(qemuImg?.args).toContain(tiny!.image_path!);
    expect(qemuImg?.args.at(-1)).toBe(machine.overlay_path);
    const qemu = runner.spawns.find((spawn) => spawn.command === 'qemu-system-x86_64');
    expect(qemu?.args).toContain('-enable-kvm');
    expect(qemu?.args).toContain('-drive');
    expect(qemu?.args.some((arg) => arg.includes(`file=${machine.overlay_path}`))).toBe(true);

    // Guest exec is bounded honestly: no guest agent is installed.
    const guestExec = await callNode(running, `/machines/${machine.id}/exec`, {
      method: 'POST',
      token: bearer,
      body: { command: 'echo', args: ['hi'] },
    });
    expect(guestExec.status).toBe(409);
    expect(String(guestExec.json.error)).toContain('Guest exec is not available');

    const stopped = await callNode(running, `/machines/${machine.id}`, {
      method: 'DELETE',
      token: bearer,
    });
    expect(stopped.status).toBe(200);
    expect(runner.killed).toContain('qemu-system-x86_64');
    expect(runner.removed).toContain(machine.overlay_path!);
    expect(running.ledger.capacity().allocated).toEqual({ cpus: 0, ram_mb: 0 });

    // Without KVM, a VM request fails closed with a structured 409.
    const noKvm = await startTestNode({
      kvm: { available: false, device_path: '/dev/kvm', reason: 'KVM (/dev/kvm) is missing' },
      runner: makeRunner({ kvmPresent: false }),
    });
    const noKvmBearer = await pairForBearer(noKvm.running);
    const noKvmManifest = (await callNode(noKvm.running, '/node/manifest')).json
      .data as NodeManifest;
    const blockedTarget = noKvmManifest.targets.find((target) => target.os_family === 'windows');
    expect(blockedTarget?.available).toBe(false);
    const rejected = await callNode(noKvm.running, '/machines', {
      method: 'POST',
      token: noKvmBearer,
      body: { target_id: blockedTarget!.id, cpus: 2, ram_mb: 2048 },
    });
    expect(rejected.status).toBe(409);
    expect(rejected.json).toMatchObject({ ok: false, reason: 'kvm_unavailable' });
    expect(noKvm.running.ledger.capacity().allocated).toEqual({ cpus: 0, ram_mb: 0 });
  });

  it('target override writes a .kory.json sidecar and updates the manifest', async () => {
    const { running, imageDir } = await startTestNode();
    const bearer = await pairForBearer(running);
    const manifest = (await callNode(running, '/node/manifest')).json.data as NodeManifest;
    const debian = manifest.targets.find((target) => target.icon_id === 'debian')!;

    const override = await callNode(
      running,
      `/node/targets/${encodeURIComponent(debian.id)}/override`,
      {
        method: 'POST',
        token: bearer,
        body: { display_name: 'Debian Workstation', icon_id: 'debian', default_cpus: 6 },
      },
    );
    expect(override.status).toBe(200);
    expect(override.json.data).toMatchObject({
      display_name: 'Debian Workstation',
      default_cpus: 6,
    });
    const sidecar = JSON.parse(
      readFileSync(join(imageDir, 'debian-13-nocloud-amd64.kory.json'), 'utf-8'),
    ) as { display_name: string; default_cpus: number };
    expect(sidecar.display_name).toBe('Debian Workstation');
    expect(sidecar.default_cpus).toBe(6);

    const refreshed = (await callNode(running, '/node/manifest')).json.data as NodeManifest;
    expect(refreshed.targets.find((target) => target.id === debian.id)?.display_name).toBe(
      'Debian Workstation',
    );
  });

  it('registers an image path outside the watched directories', async () => {
    const { running } = await startTestNode();
    const bearer = await pairForBearer(running);
    const outside = tempDir('kory-node-outside-');
    const imagePath = join(outside, 'fedora-42.qcow2');
    writeFileSync(imagePath, 'fake');
    const registered = await callNode(running, '/node/images/register', {
      method: 'POST',
      token: bearer,
      body: { path: imagePath, display_name: 'Fedora Dev' },
    });
    expect(registered.status).toBe(201);
    expect(registered.json.data).toMatchObject({
      display_name: 'Fedora Dev',
      icon_id: 'fedora',
      image_path: imagePath,
    });
  });
});

describe('backend compute-node service', () => {
  it('distinguishes rejected credentials from offline nodes and clears the status on recovery', async () => {
    const { running } = await startTestNode();
    const store = new ComputeNodeStore({
      path: join(tempDir('kory-compute-access-'), 'compute-nodes.json'),
    });
    let status: 'live' | 'offline' | 'manifest-auth' | 'no-health' = 'live';
    const service = new ComputeNodeService({
      store,
      fetch: (async (input, options) => {
        if (status === 'offline') throw new Error('connection refused');
        const path = new URL(String(input)).pathname;
        if (status === 'manifest-auth' && path === '/node/manifest') {
          return Response.json({ ok: false, error: 'Unauthorized' }, { status: 401 });
        }
        if (status === 'no-health' && path === '/node/health') {
          return Response.json({ ok: false, error: 'Not found' }, { status: 404 });
        }
        return fetch(input, options);
      }) as typeof fetch,
    });
    const pairing = { host: '127.0.0.1', port: running.port };
    await service.pair({ ...pairing, token: running.issuePairingToken().token });
    const paired = store.getNode('node-test')!;
    const remote = async (refresh = true) =>
      (await service.listNodes({ refresh })).find((node) => node.id === paired.id)!;

    store.upsertNode({ ...paired, bearer: 'expired-test-bearer' });
    expect(await remote()).toMatchObject({
      online: false,
      authentication_required: true,
      manifest: { node_id: paired.id },
    });
    expect((await remote(false)).authentication_required).toBe(true);
    await service.pair({ ...pairing, token: running.issuePairingToken().token });
    expect((await remote(false)).authentication_required).toBeUndefined();
    expect(await remote()).toMatchObject({ online: true, error: null });

    status = 'manifest-auth';
    expect(await remote()).toMatchObject({ online: false, authentication_required: true });
    status = 'offline';
    const offline = await remote();
    expect(offline.online).toBe(false);
    expect(offline.authentication_required).toBeUndefined();
    status = 'no-health';
    const legacy = await remote();
    expect(legacy.online).toBe(true);
    expect(legacy.authentication_required).toBeUndefined();
  });

  it('pairs, enrolls, inspects, overrides, spawns, execs, and destroys through a live daemon', async () => {
    const { running, nowRef } = await startTestNode();
    const storePath = join(tempDir('kory-compute-store-'), 'compute-nodes.json');
    const service = new ComputeNodeService({
      store: new ComputeNodeStore({ path: storePath, clock: () => nowRef.value }),
      clock: () => nowRef.value,
      lanIp: '192.168.1.10',
    });

    // Pair with a one-time daemon token.
    const issued = running.issuePairingToken();
    const paired = await service.pair({
      host: '127.0.0.1',
      port: running.port,
      token: issued.token,
    });
    expect(paired).toMatchObject({
      id: 'node-test',
      name: 'ROG G713PV',
      is_local: false,
      online: true,
    });
    expect(paired.manifest?.targets.some((target) => target.display_name === 'Tiny 11')).toBe(true);
    expect(JSON.stringify(paired)).not.toContain('kory_node_');

    const nodes = await service.listNodes();
    expect(nodes[0]).toMatchObject({ id: 'local', is_local: true });
    expect(nodes.some((node) => node.id === 'node-test' && node.online)).toBe(true);

    const inspect = await service.inspect('node-test');
    expect(inspect.capacity.available).toEqual({ cpus: 6, ram_mb: 14336 });
    expect(inspect.targets.length).toBeGreaterThanOrEqual(4);

    const target = inspect.targets.find((entry) => entry.display_name === 'Debian 13 (NoCloud)')!;
    const overridden = await service.overrideTarget('node-test', target.id, {
      display_name: 'Debian 13 Lab',
      icon_id: 'debian',
    });
    expect(overridden.target.display_name).toBe('Debian 13 Lab');

    const spawned = await service.createMachine({
      node_id: 'node-test',
      target_id: 'host',
      cpus: 4,
      ram_mb: 4096,
      ttl_sec: 300,
      workspace_mode: 'scratch',
    });
    expect(spawned.machine.status).toBe('running');
    expect(spawned.machine.workspace_mode).toBe('scratch');
    expect(spawned.capacity.allocated).toEqual({ cpus: 4, ram_mb: 4096 });

    const exec = await service.execMachine('node-test', spawned.machine.id, {
      command: 'echo',
      args: ['service'],
    });
    expect(exec.stdout).toBe('service\n');
    expect(exec.exit_code).toBe(0);

    const rejected = await service
      .createMachine({ node_id: 'node-test', target_id: 'host', cpus: 4, ram_mb: 1024 })
      .catch((error: unknown) => error as { status: number; body: { reason: string } });
    expect((rejected as { status: number }).status).toBe(409);
    expect((rejected as { body: { reason: string } }).body.reason).toBe('insufficient_capacity');

    const listed = await service.listMachines('node-test');
    expect(listed.machines.map((machine) => machine.id)).toContain(spawned.machine.id);

    const destroyed = await service.destroyMachine('node-test', spawned.machine.id);
    expect(destroyed.machine.status).toBe('stopped');
    expect(destroyed.capacity.allocated).toEqual({ cpus: 0, ram_mb: 0 });

    // Invite enrollment: the daemon registers a bearer and posts its manifest.
    const invite = service.createInvite('linux');
    expect(invite.token.length).toBeGreaterThanOrEqual(8);
    expect(invite.setup_command).toContain('koryphaios-node start');
    expect(invite.setup_command).toContain(invite.token);
    expect(invite.agent_prompt).toContain('compute node');
    const enrolBearer = 'kory_node_enroll_test_token_0001';
    running.pairing.registerClient(enrolBearer, 'primary');
    const enrolled = await service.enroll({
      host: '::ffff:127.0.0.1',
      body: {
        invite: invite.token,
        name: 'ROG Enrolled',
        bearer: enrolBearer,
        port: running.port,
        manifest: running.manifest(),
      },
    });
    expect(enrolled).toMatchObject({ id: 'node-test', name: 'ROG Enrolled', host: '127.0.0.1' });

    // A consumed invite cannot be replayed.
    const replay = await service
      .enroll({
        host: '127.0.0.1',
        body: {
          invite: invite.token,
          name: 'Again',
          bearer: 'kory_node_another_token_0002',
          port: running.port,
          manifest: running.manifest(),
        },
      })
      .catch((error: unknown) => error as { status: number });
    expect((replay as { status: number }).status).toBe(401);

    service.removeNode('node-test');
    const afterRemove = await service.listNodes();
    expect(afterRemove.some((node) => node.id === 'node-test')).toBe(false);
  });
});
