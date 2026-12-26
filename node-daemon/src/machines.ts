import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  COMPUTE_NODE_DEFAULT_TTL_SEC,
  COMPUTE_NODE_MAX_TTL_SEC,
  machineRejectStatus,
  type CreateMachineRequest,
  type ComputeExecutionTarget,
  type MachineErrorBody,
  type MachineExecRequest,
  type MachineExecResult,
  type MachineRecord,
  type MachineRejectReason,
  type MachineStreamServerMessage,
  type MachineWorkspaceMode,
  type NodeCapacity,
  type NodeToolAvailability,
  WORKSPACE_MODES,
} from '@koryphaios/shared';
import type { ResourceLedger } from './ledger';
import type { TargetCatalog } from './image-targets';
import type { CommandRunner, SpawnedProcess } from './runner';

export class MachineError extends Error {
  readonly status: number;
  readonly body: MachineErrorBody;

  constructor(body: MachineErrorBody) {
    super(body.error);
    this.name = 'MachineError';
    this.status = machineRejectStatus(body.reason);
    this.body = body;
  }
}

function reject(
  reason: MachineRejectReason,
  error: string,
  extra: Partial<MachineErrorBody> = {},
): MachineError {
  return new MachineError({ ok: false, reason, error, ...extra });
}

interface RunningMachine {
  record: MachineRecord;
  process?: SpawnedProcess;
  execPrefix?: string[];
}

export interface MachineManagerOptions {
  nodeId: string;
  ledger: ResourceLedger;
  catalog: TargetCatalog;
  runner: CommandRunner;
  stateDir: string;
  kvm: { available: boolean; device_path: string; reason?: string | null };
  tools: NodeToolAvailability;
  clock?: () => number;
  /** Disable background TTL timers in tests; call reapExpired() explicitly. */
  timers?: boolean;
  onEvent?: (machineId: string, message: MachineStreamServerMessage) => void;
}

export class MachineManager {
  private readonly machines = new Map<string, RunningMachine>();
  private readonly runner: CommandRunner;
  private readonly clock: () => number;
  private readonly timers: boolean;
  private readonly overlayDir: string;
  private readonly onEvent?: (machineId: string, message: MachineStreamServerMessage) => void;
  private readonly expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly options: MachineManagerOptions) {
    this.runner = options.runner;
    this.clock = options.clock ?? (() => Date.now());
    this.timers = options.timers !== false;
    this.overlayDir = join(options.stateDir, 'overlays');
    this.onEvent = options.onEvent;
  }

  list(): MachineRecord[] {
    this.reapExpired();
    return [...this.machines.values()].map((entry) => ({ ...entry.record }));
  }

  get(id: string): MachineRecord | undefined {
    this.reapExpired();
    const entry = this.machines.get(id);
    return entry ? { ...entry.record } : undefined;
  }

  capacity(): NodeCapacity {
    return this.options.ledger.capacity();
  }

  private emit(machineId: string, message: MachineStreamServerMessage): void {
    this.onEvent?.(machineId, message);
  }

  private snapshot(machineId: string): void {
    const entry = this.machines.get(machineId);
    if (entry) this.emit(machineId, { type: 'status', machine: { ...entry.record } });
  }

  private scheduleExpiry(machineId: string, expiresAt: number): void {
    if (!this.timers) return;
    const existing = this.expiryTimers.get(machineId);
    if (existing) clearTimeout(existing);
    const delay = Math.max(250, expiresAt - this.clock());
    const timer = setTimeout(() => {
      this.expiryTimers.delete(machineId);
      this.reapExpired();
    }, delay);
    timer.unref?.();
    this.expiryTimers.set(machineId, timer);
  }

  private normalizeRequest(request: Partial<CreateMachineRequest>): {
    target: ComputeExecutionTarget;
    cpus: number;
    ram_mb: number;
    ttl_sec: number;
    gui: boolean;
    workspace_mode: MachineWorkspaceMode;
  } {
    const targetId = typeof request.target_id === 'string' ? request.target_id : '';
    const target = this.options.catalog.get(targetId);
    if (!target) {
      throw reject('not_found', `Unknown target: ${targetId || '(none)'}`);
    }
    const cpus = request.cpus;
    const ram_mb = request.ram_mb;
    if (
      typeof cpus !== 'number' ||
      typeof ram_mb !== 'number' ||
      !Number.isInteger(cpus) ||
      !Number.isInteger(ram_mb) ||
      cpus <= 0 ||
      ram_mb <= 0
    ) {
      throw reject('invalid_request', 'cpus and ram_mb must be positive whole numbers');
    }
    const rawTtl = request.ttl_sec ?? COMPUTE_NODE_DEFAULT_TTL_SEC;
    if (typeof rawTtl !== 'number' || !Number.isFinite(rawTtl) || rawTtl <= 0) {
      throw reject('invalid_request', 'ttl_sec must be a positive number of seconds');
    }
    const ttl_sec = Math.min(COMPUTE_NODE_MAX_TTL_SEC, Math.max(30, Math.floor(rawTtl)));
    const workspace_mode = request.workspace_mode ?? 'repo-synced';
    if (!WORKSPACE_MODES.includes(workspace_mode)) {
      throw reject(
        'invalid_request',
        `workspace_mode must be one of: ${WORKSPACE_MODES.join(', ')}`,
      );
    }
    return {
      target,
      cpus,
      ram_mb,
      ttl_sec,
      gui: request.gui === true,
      workspace_mode,
    };
  }

  create(request: Partial<CreateMachineRequest>): MachineRecord {
    this.reapExpired();
    const normalized = this.normalizeRequest(request);
    const { target, cpus, ram_mb, ttl_sec, gui, workspace_mode } = normalized;

    if (target.kind === 'kvm_vm') {
      if (!this.options.kvm.available) {
        throw reject(
          'kvm_unavailable',
          `KVM is required for VM targets: ${this.options.kvm.reason ?? this.options.kvm.device_path + ' is missing'}`,
          { capacity: this.options.ledger.capacity() },
        );
      }
      if (!target.available) {
        throw reject(
          'target_unavailable',
          target.unavailable_reason ?? `Target ${target.display_name} is unavailable`,
          { capacity: this.options.ledger.capacity() },
        );
      }
      if (!target.image_path) {
        throw reject('target_unavailable', `Target ${target.display_name} has no image path`);
      }
    }

    const allocation = this.options.ledger.allocate(cpus, ram_mb);
    if (!allocation.ok) {
      throw new MachineError({
        ok: false,
        reason: allocation.reason,
        error: allocation.error,
        requested: allocation.requested,
        available: allocation.available,
        capacity: allocation.capacity,
      });
    }

    const now = this.clock();
    const id = `m-${randomBytes(6).toString('hex')}`;
    const record: MachineRecord = {
      id,
      node_id: this.options.nodeId,
      target_id: target.id,
      status: 'starting',
      cpus,
      ram_mb,
      ttl_sec,
      gui,
      workspace_mode,
      isolation: target.isolation,
      created_at: now,
      expires_at: now + ttl_sec * 1000,
      overlay_path: null,
      pid: null,
      error: null,
    };
    const entry: RunningMachine = { record };

    try {
      if (target.kind === 'kvm_vm') {
        this.provisionVm(entry, target, gui);
      } else {
        // Host targets hold a ledger reservation and may scope execs through
        // systemd-run with CPUQuota + MemoryMax when cgroups are available.
        entry.execPrefix =
          target.kind === 'host_cgroup' && this.options.tools.systemd_run
            ? [
                'systemd-run',
                '--scope',
                '--quiet',
                `-p`,
                `CPUQuota=${cpus * 100}%`,
                `-p`,
                `MemoryMax=${ram_mb}M`,
                '--',
              ]
            : undefined;
        entry.record.status = 'running';
      }
    } catch (error) {
      this.options.ledger.release(cpus, ram_mb);
      this.options.runner.removePath(join(this.overlayDir, `${id}.qcow2`));
      const message = error instanceof Error ? error.message : String(error);
      throw reject('target_unavailable', `Could not start machine: ${message}`, {
        capacity: this.options.ledger.capacity(),
      });
    }

    this.machines.set(id, entry);
    this.scheduleExpiry(id, record.expires_at);
    this.snapshot(id);
    return { ...record };
  }

  private provisionVm(entry: RunningMachine, target: ComputeExecutionTarget, gui: boolean): void {
    const record = entry.record;
    const base = target.image_path!;
    const overlay = join(this.overlayDir, `${record.id}.qcow2`);
    const mkdirResult = this.runner.runSync('mkdir', ['-p', this.overlayDir], { timeoutMs: 5000 });
    if (mkdirResult.status !== 0 && this.runner.which('mkdir')) {
      // A fake runner may not implement mkdir; the real overlay create below is
      // the authoritative failure point.
    }
    const create = this.runner.runSync(
      'qemu-img',
      ['create', '-f', 'qcow2', '-F', 'qcow2', '-b', base, overlay],
      { timeoutMs: 30_000 },
    );
    if (create.status !== 0) {
      throw new Error(
        `qemu-img overlay failed: ${(create.stderr || create.stdout || 'unknown error').trim().slice(0, 300)}`,
      );
    }
    record.overlay_path = overlay;
    const args = [
      '-enable-kvm',
      '-cpu',
      'host',
      '-m',
      String(record.ram_mb),
      '-smp',
      String(record.cpus),
      '-drive',
      `file=${overlay},if=virtio,format=qcow2`,
      '-netdev',
      'user,id=n0',
      '-device',
      'virtio-net-pci,netdev=n0',
      ...(gui ? ['-device', 'virtio-vga'] : ['-display', 'none']),
    ];
    if (gui) args.push('-vnc', '127.0.0.1:0');
    const child = this.runner.spawn('qemu-system-x86_64', args, {});
    if (!child.pid) throw new Error('qemu-system-x86_64 did not start');
    entry.process = child;
    record.pid = child.pid;
    record.status = 'running';
    child.onExit((code) => {
      const current = this.machines.get(record.id);
      if (!current || current.record.status === 'stopped') return;
      current.record.status = 'failed';
      current.record.error = `VM exited with code ${code ?? 'unknown'}`;
      this.options.ledger.release(current.record.cpus, current.record.ram_mb);
      this.snapshot(record.id);
      this.cleanupFiles(current);
    });
  }

  private cleanupFiles(entry: RunningMachine): void {
    if (entry.record.overlay_path) {
      this.runner.removePath(entry.record.overlay_path);
      entry.record.overlay_path = null;
    }
    const timer = this.expiryTimers.get(entry.record.id);
    if (timer) {
      clearTimeout(timer);
      this.expiryTimers.delete(entry.record.id);
    }
  }

  private stopEntry(entry: RunningMachine, status: MachineRecord['status'] = 'stopped'): void {
    const record = entry.record;
    if (record.status === 'stopped') return;
    try {
      entry.process?.kill();
    } catch {
      /* already gone */
    }
    if (record.status !== 'failed') {
      this.options.ledger.release(record.cpus, record.ram_mb);
    }
    record.status = status;
    record.pid = null;
    this.cleanupFiles(entry);
    this.snapshot(record.id);
  }

  destroy(id: string): MachineRecord {
    this.reapExpired();
    const entry = this.machines.get(id);
    if (!entry) throw reject('not_found', `Machine not found: ${id}`);
    this.stopEntry(entry);
    return { ...entry.record };
  }

  reapExpired(now: number = this.clock()): string[] {
    const reaped: string[] = [];
    for (const [id, entry] of this.machines) {
      if (entry.record.status === 'stopped') continue;
      if (entry.record.expires_at <= now) {
        this.stopEntry(entry);
        reaped.push(id);
      }
    }
    return reaped;
  }

  async exec(
    id: string,
    request: Partial<MachineExecRequest>,
    callbacks: {
      onStdout?: (chunk: string) => void;
      onStderr?: (chunk: string) => void;
    } = {},
  ): Promise<MachineExecResult> {
    this.reapExpired();
    const entry = this.machines.get(id);
    if (!entry) throw reject('not_found', `Machine not found: ${id}`);
    if (entry.record.status !== 'running') {
      throw reject('target_unavailable', `Machine ${id} is ${entry.record.status}`);
    }
    if (entry.record.isolation === 'kvm-vm') {
      throw reject(
        'target_unavailable',
        'Guest exec is not available for VM targets: no guest agent is installed. Use the stream for lifecycle status.',
      );
    }
    const command = typeof request.command === 'string' ? request.command.trim() : '';
    if (!command) throw reject('invalid_request', 'command is required');
    if (/[\0]/u.test(command)) throw reject('invalid_request', 'command contains a null byte');
    const extraArgs = Array.isArray(request.args)
      ? request.args.filter((arg): arg is string => typeof arg === 'string')
      : [];
    const prefix = entry.execPrefix ?? [];
    const args = [...prefix.slice(1), command, ...extraArgs];
    const executable = prefix.length > 0 ? prefix[0]! : command;
    const timeoutMs = Math.min(
      10 * 60 * 1000,
      Math.max(1000, Number(request.timeout_ms) || 30_000),
    );
    const limit = 2 * 1024 * 1024;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const child = this.runner.spawn(executable, prefix.length > 0 ? args : extraArgs, {
      cwd: typeof request.cwd === 'string' && request.cwd ? request.cwd : undefined,
      onStdout: (chunk) => {
        if (stdout.length < limit) stdout += chunk;
        callbacks.onStdout?.(chunk);
      },
      onStderr: (chunk) => {
        if (stderr.length < limit) stderr += chunk;
        callbacks.onStderr?.(chunk);
      },
    });
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    }, timeoutMs);
    timer.unref?.();
    let code: number | null = null;
    try {
      code = await child.exited;
    } finally {
      clearTimeout(timer);
    }
    return { exit_code: code, stdout, stderr, timed_out: timedOut };
  }

  /** Stop every machine. Used on daemon shutdown; overlays are ephemeral. */
  shutdown(): void {
    for (const entry of this.machines.values()) {
      if (entry.record.status !== 'stopped') this.stopEntry(entry);
    }
  }
}
