import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { COMPUTE_NODE_PAIRING_TTL_MS } from '@koryphaios/shared';

interface StoredPairingToken {
  token_hash: string;
  expires_at: number;
  used_at?: number | null;
}

interface StoredClient {
  id: string;
  name: string;
  bearer_hash: string;
  created_at: number;
}

interface PairingFile {
  version: 1;
  node_id: string;
  clients: StoredClient[];
  pairing_tokens: StoredPairingToken[];
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function hashesEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
}

export function generateBearerToken(): string {
  return `kory_node_${randomBytes(24).toString('hex')}`;
}

/**
 * Pairing tokens are short-lived and single use. The daemon only persists
 * hashes of pairing tokens and client bearer tokens (0600 file), so a copied
 * state file cannot be replayed as a bearer.
 */
export class PairingStore {
  private file: PairingFile;
  private readonly authPath: string;
  private readonly nodePath: string;
  private readonly clock: () => number;

  constructor(options: { stateDir: string; clock?: () => number }) {
    const dir = options.stateDir;
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.authPath = join(dir, 'auth.json');
    this.nodePath = join(dir, 'node.json');
    this.clock = options.clock ?? (() => Date.now());
    this.file = this.load();
  }

  private load(): PairingFile {
    let file: PairingFile | null = null;
    if (existsSync(this.authPath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.authPath, 'utf-8')) as Partial<PairingFile>;
        if (
          parsed &&
          parsed.version === 1 &&
          typeof parsed.node_id === 'string' &&
          Array.isArray(parsed.clients) &&
          Array.isArray(parsed.pairing_tokens)
        ) {
          file = {
            version: 1,
            node_id: parsed.node_id,
            clients: parsed.clients as StoredClient[],
            pairing_tokens: parsed.pairing_tokens as StoredPairingToken[],
          };
        }
      } catch {
        file = null;
      }
    }
    if (!file) {
      file = {
        version: 1,
        node_id: randomBytes(12).toString('hex'),
        clients: [],
        pairing_tokens: [],
      };
      this.save(file);
    }
    return file;
  }

  private save(file: PairingFile = this.file): void {
    const temporary = `${this.authPath}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(file, null, 2)}\n`, {
      encoding: 'utf-8',
      mode: 0o600,
    });
    renameSync(temporary, this.authPath);
    try {
      chmodSync(this.authPath, 0o600);
    } catch {
      /* Windows has no POSIX mode bits. */
    }
  }

  get nodeId(): string {
    return this.file.node_id;
  }

  issuePairingToken(ttlMs: number = COMPUTE_NODE_PAIRING_TTL_MS): {
    token: string;
    expires_at: number;
  } {
    const now = this.clock();
    this.file.pairing_tokens = this.file.pairing_tokens.filter(
      (entry) => entry.expires_at > now && !entry.used_at,
    );
    const token = randomBytes(24).toString('hex');
    const expires_at = now + Math.max(30_000, Math.min(ttlMs, COMPUTE_NODE_PAIRING_TTL_MS));
    this.file.pairing_tokens.push({ token_hash: sha256Hex(token), expires_at });
    this.save();
    return { token, expires_at };
  }

  exchangePairingToken(
    token: string,
    clientName?: string,
  ): { ok: true; client_id: string; bearer: string } | { ok: false; error: string } {
    if (typeof token !== 'string' || token.trim().length < 16) {
      return { ok: false, error: 'Pairing token is required' };
    }
    const now = this.clock();
    const hash = sha256Hex(token.trim());
    const entry = this.file.pairing_tokens.find((candidate) =>
      hashesEqual(candidate.token_hash, hash),
    );
    if (!entry || entry.used_at) {
      return { ok: false, error: 'Unknown or already used pairing token' };
    }
    if (entry.expires_at <= now) {
      return { ok: false, error: 'Pairing token has expired' };
    }
    entry.used_at = now;
    const bearer = generateBearerToken();
    const client: StoredClient = {
      id: randomBytes(8).toString('hex'),
      name: (clientName ?? 'Koryphaios client').trim().slice(0, 80) || 'Koryphaios client',
      bearer_hash: sha256Hex(bearer),
      created_at: now,
    };
    this.file.clients.push(client);
    this.save();
    return { ok: true, client_id: client.id, bearer };
  }

  /** Register a client bearer that was exchanged out of band (invite enrollment). */
  registerClient(bearer: string, clientName: string): string {
    const client: StoredClient = {
      id: randomBytes(8).toString('hex'),
      name: clientName.trim().slice(0, 80) || 'Koryphaios primary',
      bearer_hash: sha256Hex(bearer),
      created_at: this.clock(),
    };
    this.file.clients.push(client);
    this.save();
    return client.id;
  }

  verifyBearer(authorization: string | null | undefined): boolean {
    if (!authorization) return false;
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    if (!match) return false;
    const hash = sha256Hex(match[1]!);
    return this.file.clients.some((client) => hashesEqual(client.bearer_hash, hash));
  }

  revokeAll(): void {
    this.file.clients = [];
    this.save();
  }
}
