import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { COMPUTE_NODE_INVITE_TTL_MS, type PairedNodeRecord } from '@koryphaios/shared';

interface StoredInvite {
  token: string;
  expires_at: number;
  used_at?: number | null;
}

interface ComputeNodeFile {
  version: 1;
  nodes: PairedNodeRecord[];
  invites: StoredInvite[];
}

export function computeNodesStorePath(): string {
  const override = process.env.KORYPHAIOS_COMPUTE_NODES_PATH?.trim();
  if (override) return override;
  const dataRoot =
    process.env.KORYPHAIOS_DATA_DIR?.trim() || join(homedir(), '.config', 'koryphaios');
  return join(dataRoot, 'compute-nodes.json');
}

/** Paired compute nodes and one-time enrollment invites, stored at 0600. */
export class ComputeNodeStore {
  private file: ComputeNodeFile;
  private readonly path: string;
  private readonly clock: () => number;

  constructor(options: { path?: string; clock?: () => number } = {}) {
    this.path = options.path ?? computeNodesStorePath();
    this.clock = options.clock ?? (() => Date.now());
    this.file = this.load();
  }

  private load(): ComputeNodeFile {
    if (!existsSync(this.path)) {
      return { version: 1, nodes: [], invites: [] };
    }
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf-8')) as Partial<ComputeNodeFile>;
      if (
        parsed &&
        parsed.version === 1 &&
        Array.isArray(parsed.nodes) &&
        Array.isArray(parsed.invites)
      ) {
        return {
          version: 1,
          nodes: (parsed.nodes as PairedNodeRecord[]).filter(
            (node) =>
              node &&
              typeof node.id === 'string' &&
              typeof node.host === 'string' &&
              typeof node.port === 'number' &&
              typeof node.bearer === 'string',
          ),
          invites: parsed.invites as StoredInvite[],
        };
      }
    } catch {
      /* corrupt file: start clean rather than crash the backend */
    }
    return { version: 1, nodes: [], invites: [] };
  }

  private save(): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(this.file, null, 2)}\n`, {
      encoding: 'utf-8',
      mode: 0o600,
    });
    renameSync(temporary, this.path);
    try {
      chmodSync(this.path, 0o600);
    } catch {
      /* Windows has no POSIX mode bits. */
    }
  }

  listNodes(): PairedNodeRecord[] {
    return this.file.nodes.map((node) => ({ ...node }));
  }

  getNode(id: string): PairedNodeRecord | undefined {
    return this.file.nodes.find((node) => node.id === id);
  }

  upsertNode(node: PairedNodeRecord): PairedNodeRecord {
    const index = this.file.nodes.findIndex((candidate) => candidate.id === node.id);
    if (index >= 0) this.file.nodes[index] = { ...node };
    else this.file.nodes.push({ ...node });
    this.save();
    return { ...node };
  }

  touchNode(id: string, at: number = this.clock()): void {
    const node = this.file.nodes.find((candidate) => candidate.id === id);
    if (!node) return;
    node.last_seen_at = at;
    this.save();
  }

  removeNode(id: string): boolean {
    const before = this.file.nodes.length;
    this.file.nodes = this.file.nodes.filter((node) => node.id !== id);
    if (this.file.nodes.length === before) return false;
    this.save();
    return true;
  }

  createInvite(ttlMs: number = COMPUTE_NODE_INVITE_TTL_MS): {
    token: string;
    expires_at: number;
  } {
    const now = this.clock();
    this.file.invites = this.file.invites.filter(
      (invite) => invite.expires_at > now && !invite.used_at,
    );
    const token = `${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const expires_at = now + Math.max(60_000, Math.min(ttlMs, COMPUTE_NODE_INVITE_TTL_MS));
    this.file.invites.push({ token, expires_at });
    this.save();
    return { token, expires_at };
  }

  consumeInvite(token: string): { ok: true } | { ok: false; error: string } {
    const now = this.clock();
    const invite = this.file.invites.find((entry) => entry.token === token);
    if (!invite || invite.used_at) return { ok: false, error: 'Unknown or already used invite' };
    if (invite.expires_at <= now) return { ok: false, error: 'Invite has expired' };
    invite.used_at = now;
    this.save();
    return { ok: true };
  }
}
