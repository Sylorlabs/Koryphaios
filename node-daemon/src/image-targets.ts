import { createHash } from 'node:crypto';
import { readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import {
  isolationForKind,
  parseTargetSidecar,
  resolveOsIconId,
  resolveTargetIdentity,
  type ComputeExecutionTarget,
  type ExecutionTargetKind,
  type NodeToolAvailability,
  type OsIconId,
  type ProbeMetadata,
  type TargetSidecar,
} from '@koryphaios/shared';
import type { HostOsInfo } from './os-probe';
import { createDefaultRunner, fileFingerprint, type CommandRunner } from './runner';

export const IMAGE_EXTENSIONS = new Set(['.qcow2', '.img', '.iso', '.raw']);

export interface TargetCatalogOptions {
  nodeId: string;
  hostOs: HostOsInfo;
  stateDir: string;
  imageDirs: string[];
  tools: NodeToolAvailability;
  kvm: { available: boolean; device_path: string; reason?: string | null };
  runner?: CommandRunner;
  hostOverrideFile?: string;
  hasDisplay?: boolean;
  includeHost?: boolean;
}

function shortHash(value: string): string {
  return createHash('sha1').update(value).digest('hex').slice(0, 8);
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36);
}

function sidecarPathFor(imagePath: string): string {
  const dir = dirname(imagePath);
  const base = basename(imagePath, extname(imagePath));
  return join(dir, `${base}.kory.json`);
}

export function detectTools(runner: CommandRunner, linux: boolean): NodeToolAvailability {
  return {
    osinfo_detect: Boolean(runner.which('osinfo-detect')),
    virt_inspector: Boolean(runner.which('virt-inspector')),
    qemu_img: Boolean(runner.which('qemu-img')),
    qemu_system: Boolean(runner.which('qemu-system-x86_64')),
    systemd_run: linux && Boolean(runner.which('systemd-run')),
  };
}

export function detectKvm(
  runner: CommandRunner,
  kvmDevice = process.env.KORY_NODE_KVM_DEVICE || '/dev/kvm',
): { available: boolean; device_path: string; reason?: string | null } {
  if (runner.pathExists(kvmDevice)) {
    return { available: true, device_path: kvmDevice };
  }
  return {
    available: false,
    device_path: kvmDevice,
    reason: `KVM (${kvmDevice}) is not available on this host`,
  };
}

function probeFromOsinfo(runner: CommandRunner, path: string): ProbeMetadata | null {
  const output = runner.runSync('osinfo-detect', ['--iso', path], { timeoutMs: 8000 });
  if (output.status !== 0) return null;
  const text = `${output.stdout}\n${output.stderr}`;
  const osMatch = /OS:\s*"([^"]+)"/i.exec(text) ?? /OS:\s*(.+)$/im.exec(text);
  const name = osMatch?.[1]?.trim();
  if (!name) return null;
  return { display_name: name, base_os: name };
}

function probeFromVirtInspector(runner: CommandRunner, path: string): ProbeMetadata | null {
  const output = runner.runSync('virt-inspector', ['--xml', path], { timeoutMs: 12_000 });
  if (output.status !== 0 || !output.stdout.trim()) return null;
  const xml = output.stdout;
  const tag = (name: string): string =>
    new RegExp(`<${name}>([^<]+)</${name}>`, 'i').exec(xml)?.[1]?.trim() ?? '';
  const product = tag('product_name');
  const name = tag('name');
  const distro = tag('distro');
  const display = product || name || distro;
  if (!display) return null;
  const lower = `${display} ${distro}`.toLowerCase();
  const os_family = /windows/.test(lower)
    ? 'windows'
    : /macos|darwin/.test(lower)
      ? 'macos'
      : 'linux';
  return { display_name: display, base_os: display, os_family };
}

export function probeImageMetadata(
  runner: CommandRunner,
  path: string,
  ext: string,
): ProbeMetadata | null {
  try {
    if (ext === '.iso') return probeFromOsinfo(runner, path);
    return probeFromVirtInspector(runner, path);
  } catch {
    return null;
  }
}

function readSidecar(runner: CommandRunner, path: string): TargetSidecar | null {
  const sidecarPath = sidecarPathFor(path);
  if (!runner.pathExists(sidecarPath)) return null;
  const text = runner.readText(sidecarPath);
  if (!text) return null;
  try {
    return parseTargetSidecar(JSON.parse(text));
  } catch {
    return null;
  }
}

function isoVolumeLabel(runner: CommandRunner, path: string): string | undefined {
  if (!runner.which('blkid')) return undefined;
  const result = runner.runSync('blkid', ['-o', 'value', '-s', 'LABEL', path], { timeoutMs: 4000 });
  const label = result.status === 0 ? result.stdout.trim() : '';
  return label || undefined;
}

function hostTargetId(): string {
  return 'host';
}

/**
 * Cached catalog of execution targets. Cache keys include path + mtime + size so
 * editing an image or its sidecar refreshes the target on the next read.
 */
export class TargetCatalog {
  private readonly options: TargetCatalogOptions;
  private readonly runner: CommandRunner;
  private cache = new Map<string, { fingerprint: string; target: ComputeExecutionTarget }>();
  private readonly hostOverrideFile: string;
  private readonly registeredFile: string;

  constructor(options: TargetCatalogOptions) {
    this.options = options;
    this.runner = options.runner ?? createDefaultRunner();
    this.hostOverrideFile = options.hostOverrideFile ?? join(options.stateDir, 'host-target.json');
    this.registeredFile = join(options.stateDir, 'registered-images.json');
  }

  private registeredImagePaths(): string[] {
    if (!this.runner.pathExists(this.registeredFile)) return [];
    const text = this.runner.readText(this.registeredFile);
    if (!text) return [];
    try {
      const parsed = JSON.parse(text) as unknown;
      return Array.isArray(parsed)
        ? parsed.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
        : [];
    } catch {
      return [];
    }
  }

  /** Register an image outside the watched directories by absolute path. */
  async registerImage(
    inputPath: string,
    sidecarPatch: TargetSidecar = {},
  ): Promise<ComputeExecutionTarget | null> {
    const path = resolve(inputPath);
    const ext = extname(path).toLowerCase();
    if (!IMAGE_EXTENSIONS.has(ext)) {
      throw new Error(`Unsupported image type: ${ext || '(none)'}. Use .qcow2, .img, .iso or .raw`);
    }
    if (!this.runner.pathExists(path)) {
      throw new Error(`Image not found on the node: ${path}`);
    }
    const patch = parseTargetSidecar(sidecarPatch);
    if (patch && Object.keys(patch).length > 0) {
      const existing = readSidecar(this.runner, path) ?? {};
      const merged = parseTargetSidecar({ ...existing, ...patch }) ?? {};
      writeFileSync(sidecarPathFor(path), `${JSON.stringify(merged, null, 2)}\n`, {
        encoding: 'utf-8',
        mode: 0o644,
      });
    }
    const registered = this.registeredImagePaths();
    if (!registered.includes(path)) {
      registered.push(path);
      writeFileSync(this.registeredFile, `${JSON.stringify(registered, null, 2)}\n`, {
        encoding: 'utf-8',
        mode: 0o600,
      });
    }
    this.cache.delete(path);
    const target = this.list().find((entry) => entry.image_path === path);
    return target ?? null;
  }

  private hostTarget(): ComputeExecutionTarget {
    const { hostOs, tools } = this.options;
    const kind: ExecutionTargetKind =
      hostOs.family === 'linux' && tools.systemd_run ? 'host_cgroup' : 'host_process';
    let sidecar: TargetSidecar | null = null;
    if (this.runner.pathExists(this.hostOverrideFile)) {
      const text = this.runner.readText(this.hostOverrideFile);
      if (text) {
        try {
          sidecar = parseTargetSidecar(JSON.parse(text));
        } catch {
          sidecar = null;
        }
      }
    }
    return {
      id: hostTargetId(),
      node_id: this.options.nodeId,
      display_name: sidecar?.display_name ?? 'This Machine',
      kind,
      isolation: isolationForKind(kind),
      os_family: hostOs.family,
      icon_id: resolveOsIconId(sidecar?.icon_id ?? hostOs.icon_id, hostOs.family),
      base_os: sidecar?.base_os ?? hostOs.name,
      backend: kind === 'host_cgroup' ? 'host_cgroup' : 'host_process',
      gui_capable: sidecar?.gui_capable ?? Boolean(this.options.hasDisplay),
      min_ram_mb: sidecar?.min_ram_mb ?? 512,
      default_ram_mb: sidecar?.default_ram_mb ?? 2048,
      default_cpus: sidecar?.default_cpus ?? 2,
      available: true,
      unavailable_reason: null,
      boot_estimate_sec: 0,
      image_path: null,
      source: 'host',
    };
  }

  private scanImageFiles(): string[] {
    const files: string[] = [];
    for (const registered of this.registeredImagePaths()) {
      if (!IMAGE_EXTENSIONS.has(extname(registered).toLowerCase())) continue;
      if (!this.runner.pathExists(registered)) continue;
      files.push(registered);
    }
    for (const dir of this.options.imageDirs) {
      for (const candidate of new Set([dir, resolve(dir)])) {
        let entries: string[];
        try {
          entries = readdirSync(candidate);
        } catch {
          continue;
        }
        for (const entry of entries) {
          const full = join(candidate, entry);
          try {
            if (!statSync(full).isFile()) continue;
          } catch {
            continue;
          }
          if (IMAGE_EXTENSIONS.has(extname(entry).toLowerCase())) files.push(full);
        }
        break;
      }
    }
    return [...new Set(files)].sort();
  }

  private targetForImage(path: string): ComputeExecutionTarget {
    const ext = extname(path).toLowerCase();
    const sidecar = readSidecar(this.runner, path);
    const probe = probeImageMetadata(this.runner, path, ext);
    const volumeLabel = ext === '.iso' ? isoVolumeLabel(this.runner, path) : undefined;
    const identity = resolveTargetIdentity({
      filename: basename(path),
      volumeLabel,
      sidecar,
      probe,
    });
    const { kvm, tools } = this.options;
    let available = true;
    let unavailable_reason: string | null = null;
    if (!kvm.available) {
      available = false;
      unavailable_reason = kvm.reason ?? 'KVM is not available on this host';
    } else if (!tools.qemu_img || !tools.qemu_system) {
      available = false;
      unavailable_reason = 'qemu-img and qemu-system-x86_64 are required for VM targets';
    }
    const id = `vm-${slug(basename(path, ext))}-${shortHash(path)}`;
    return {
      id,
      node_id: this.options.nodeId,
      display_name: identity.display_name,
      kind: 'kvm_vm',
      isolation: 'kvm-vm',
      os_family: identity.os_family,
      icon_id: identity.icon_id,
      base_os: identity.base_os,
      backend: sidecar?.backend === 'kvm' || !sidecar?.backend ? 'kvm' : sidecar.backend,
      gui_capable: sidecar?.gui_capable ?? identity.gui_capable,
      min_ram_mb: sidecar?.min_ram_mb ?? (identity.os_family === 'windows' ? 4096 : 1024),
      default_ram_mb:
        sidecar?.default_ram_mb ??
        (identity.os_family === 'windows' ? 6144 : identity.os_family === 'linux' ? 2048 : 4096),
      default_cpus: sidecar?.default_cpus ?? 2,
      available,
      unavailable_reason,
      boot_estimate_sec:
        identity.os_family === 'windows' ? 45 : identity.os_family === 'macos' ? 25 : 12,
      image_path: path,
      source: identity.source,
    };
  }

  list(): ComputeExecutionTarget[] {
    const targets: ComputeExecutionTarget[] = [];
    if (this.options.includeHost !== false) targets.push(this.hostTarget());
    const seen = new Set<string>();
    for (const path of this.scanImageFiles()) {
      const fingerprint = fileFingerprint(path) ?? path;
      const sidecar = sidecarPathFor(path);
      const sidecarFingerprint = fileFingerprint(sidecar) ?? '';
      const cacheKey = `${fingerprint}|${sidecarFingerprint}|${this.options.kvm.available}|${JSON.stringify(this.options.tools)}|${this.options.hostOs.icon_id}`;
      let cached = this.cache.get(path);
      if (!cached || cached.fingerprint !== cacheKey) {
        cached = { fingerprint: cacheKey, target: this.targetForImage(path) };
        this.cache.set(path, cached);
      }
      if (seen.has(cached.target.id)) continue;
      seen.add(cached.target.id);
      targets.push(cached.target);
    }
    return targets;
  }

  get(id: string): ComputeExecutionTarget | undefined {
    return this.list().find((target) => target.id === id);
  }

  async override(id: string, patch: TargetSidecar): Promise<ComputeExecutionTarget | null> {
    const existing = this.get(id);
    if (!existing) return null;
    if (existing.kind === 'kvm_vm' && existing.image_path) {
      const path = existing.image_path;
      const sidecar = readSidecar(this.runner, path) ?? {};
      const merged: TargetSidecar = { ...sidecar, ...patch };
      const clean = parseTargetSidecar(merged) ?? {};
      writeFileSync(sidecarPathFor(path), `${JSON.stringify(clean, null, 2)}\n`, {
        encoding: 'utf-8',
        mode: 0o644,
      });
    } else {
      const current = readSidecarFile(this.runner, this.hostOverrideFile) ?? {};
      const merged = parseTargetSidecar({ ...current, ...patch }) ?? {};
      writeFileSync(this.hostOverrideFile, `${JSON.stringify(merged, null, 2)}\n`, {
        encoding: 'utf-8',
        mode: 0o600,
      });
    }
    this.cache.delete(existing.image_path ?? '__host__');
    return this.get(id) ?? null;
  }
}

function readSidecarFile(runner: CommandRunner, path: string): TargetSidecar | null {
  if (!runner.pathExists(path)) return null;
  const text = runner.readText(path);
  if (!text) return null;
  try {
    return parseTargetSidecar(JSON.parse(text));
  } catch {
    return null;
  }
}

export function sidecarWritePath(imagePath: string): string {
  return sidecarPathFor(imagePath);
}

export function iconForHost(family: HostOsInfo['family']): OsIconId {
  return resolveOsIconId(undefined, family);
}
