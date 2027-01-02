import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';

interface BridgeTurn {
  sessionId: string;
  role: string;
  agentId?: string;
  provider: string;
  model: string;
  accountId?: string;
  /** Local to one provider attempt, never serialized or supplied by a client. */
  onToolDispatch?: () => void;
}

const workspaceScope = new AsyncLocalStorage<{ root?: string; turn?: Readonly<BridgeTurn> }>();
/** Keep grants created by a CLI turn bound to the host-selected worker/chat
 * checkout. Each iterator step executes in its own async-local scope. */
export async function* withBridgeWorkspace<T>(
  root: string | undefined,
  stream: AsyncGenerator<T>,
  turn?: BridgeTurn,
): AsyncGenerator<T> {
  const scope = { root, turn: turn && Object.freeze({ ...turn }) };
  try {
    for (;;) {
      const next = await workspaceScope.run(scope, () => stream.next());
      if (next.done) return;
      yield next.value;
    }
  } finally {
    await workspaceScope.run(scope, () => stream.return(undefined as never));
  }
}
import { lstatSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { createPrivateCliTextArtifact, type PrivateCliArtifact } from './private-cli-transport';
import { hasPosixPermissionBits } from '../runtime/platform';

export type BridgeGrantAudience = 'mcp' | 'hook';
export type BridgeGrantAction =
  | 'mcp:catalog'
  | 'mcp:execute'
  | 'hook:pre-tool'
  | 'hook:post-tool'
  | 'hook:permission'
  | 'hook:prompt-submit'
  | 'hook:stop'
  | 'hook:session-start'
  | 'hook:session-end';

interface BridgeGrantFilePayload {
  version: 1;
  grantId: string;
  secret: string;
  sessionId: string;
  role: string;
  actions: BridgeGrantAction[];
  expiresAt: number;
}

interface BridgeGrantRecord extends Omit<BridgeGrantFilePayload, 'secret'> {
  workspaceRoot?: string;
  turn?: Readonly<BridgeTurn>;
  secret: Buffer;
  artifact: PrivateCliArtifact;
  usedNonces: Map<string, number>;
  abortController: AbortController;
  /** A lease owns this grant for the lifetime of its child process, so the
   * wall-clock expiry must never prune it out from under a running turn. */
  leaseOwned: boolean;
}

export interface BridgeGrantHandle {
  grantId: string;
  path: string;
  directory: string;
  expiresAt: number;
}

/** Auxiliary provider calls (the compaction summarizer, the tool-output
 * summarizer, and CLI web research) run under a synthetic child session id
 * derived from the real chat, so provider-native state stays isolated from
 * the chat's own conversation. The bridge resolves such an id to its parent
 * chat; the parent is the segment before the first auxiliary lane marker. */
const AUXILIARY_BRIDGE_SESSION_RE = /^(.+?):(?:compaction:.+|tool-summary|web-search:.+)$/;

export function auxiliaryBridgeSessionParent(sessionId: string): string | null {
  return AUXILIARY_BRIDGE_SESSION_RE.exec(sessionId)?.[1] ?? null;
}

export interface VerifiedBridgeGrant {
  /** Host-owned root, never read from a request body or mutable grant file. */
  workspaceRoot?: string;
  /** Local metadata only. This is never serialized in the grant file or taken from the CLI. */
  turn?: Readonly<BridgeTurn>;
  grantId: string;
  sessionId: string;
  role: string;
  audience: BridgeGrantAudience;
  action: BridgeGrantAction;
  /** Aborts immediately when the owning turn lease or session revokes this grant. */
  signal: AbortSignal;
}

const GRANT_LIFETIME_MS = 10 * 60 * 1000;
/** Backstop for a grant owned by a live lease. The lease is authoritative: it
 * revokes and deletes the grant file when its child closes, so wall-clock
 * expiry only bounds a crashed owner. Ten minutes was measured against a real
 * turn: once it lapsed, every later hook in a still-running child was refused
 * with "Kory permission authorization is unavailable". */
const LEASE_GRANT_LIFETIME_MS = 6 * 60 * 60 * 1000;
const REQUEST_CLOCK_SKEW_MS = 60 * 1000;
const MAX_USED_NONCES_PER_GRANT = 2_048;
const grants = new Map<string, BridgeGrantRecord>();
const ALLOWED_BRIDGE_ACTIONS: ReadonlySet<BridgeGrantAction> = new Set([
  'mcp:catalog',
  'mcp:execute',
  'hook:pre-tool',
  'hook:post-tool',
  'hook:permission',
  'hook:prompt-submit',
  'hook:stop',
  'hook:session-start',
  'hook:session-end',
]);

function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`;
}

function bodyDigest(body: unknown): string {
  return createHash('sha256').update(canonicalJson(body)).digest('base64url');
}

function signingPayload(
  audience: BridgeGrantAudience,
  method: string,
  path: string,
  timestamp: number,
  nonce: string,
  body: unknown,
): string {
  return [
    'kory-bridge-v1',
    audience,
    method.toUpperCase(),
    path,
    timestamp,
    nonce,
    bodyDigest(body),
  ].join('\n');
}

function signatureFor(secret: Buffer, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

function normalizedActions(actions: readonly BridgeGrantAction[]): BridgeGrantAction[] {
  return [...new Set(actions)].sort();
}

function audienceForAction(action: BridgeGrantAction): BridgeGrantAudience {
  return action.startsWith('mcp:') ? 'mcp' : 'hook';
}

export function bridgeActionForPath(
  audience: BridgeGrantAudience,
  path: string,
): BridgeGrantAction | null {
  const prefix = '/api/v1/mcp-bridge/';
  if (!path.startsWith(prefix)) return null;
  const suffix = path.slice(prefix.length);
  const candidate = (
    audience === 'mcp' ? `mcp:${suffix}` : `hook:${suffix.replace(/^hooks\//, '')}`
  ) as BridgeGrantAction;
  return ALLOWED_BRIDGE_ACTIONS.has(candidate) && audienceForAction(candidate) === audience
    ? candidate
    : null;
}

function pruneExpiredGrants(now = Date.now()): void {
  for (const [grantId, grant] of grants) {
    if (grant.expiresAt > now) continue;
    // A lease-owned grant is revoked when its child closes. Pruning it on the
    // wall clock instead deleted the grant file of a turn that was still
    // running, and every later hook in that child was refused with
    // "Kory permission authorization is unavailable".
    if (grant.leaseOwned) continue;
    grants.delete(grantId);
    grant.artifact.cleanup();
  }
}

/** Mint or reuse a short-lived grant whose secret exists only in backend
 * memory and a 0600 file under a 0700 directory. Config/argv receive only the
 * opaque file path. Every HTTP request is nonce-bound and replay rejected. */
export function getKoryBridgeGrant(
  sessionId: string,
  role: string,
  actions: readonly BridgeGrantAction[],
  options: { leaseOwned?: boolean } = {},
): BridgeGrantHandle {
  if (!sessionId || !role || actions.length === 0) {
    throw new Error('Bridge grant requires a session, role, and explicit action scope');
  }
  if (actions.some((action) => !ALLOWED_BRIDGE_ACTIONS.has(action))) {
    throw new Error('Bridge grant contains an unsupported action');
  }
  const now = Date.now();
  pruneExpiredGrants(now);
  const scopedActions = normalizedActions(actions);
  const grantId = randomUUID();
  const secret = randomBytes(32);
  const leaseOwned = options.leaseOwned === true;
  const expiresAt = now + (leaseOwned ? LEASE_GRANT_LIFETIME_MS : GRANT_LIFETIME_MS);
  const payload: BridgeGrantFilePayload = {
    version: 1,
    grantId,
    secret: secret.toString('base64url'),
    sessionId,
    role,
    actions: scopedActions,
    expiresAt,
  };
  const artifact = createPrivateCliTextArtifact('bridge-grant', JSON.stringify(payload), 'json');
  const scope = workspaceScope.getStore();
  const turn = scope?.turn;
  const record: BridgeGrantRecord = {
    ...payload,
    workspaceRoot: scope?.root,
    turn: turn && turn.sessionId === sessionId && turn.role === role ? turn : undefined,
    secret,
    artifact,
    usedNonces: new Map(),
    abortController: new AbortController(),
    leaseOwned,
  };
  grants.set(grantId, record);
  return { grantId, path: artifact.path, directory: artifact.directory, expiresAt };
}

function readGrantFile(path: string): BridgeGrantFilePayload {
  const fileStat = lstatSync(path);
  const parentStat = lstatSync(dirname(path));
  // Windows does not support Unix-style file permissions (chmod). Node.js
  // reports 0o666 for files and 0o777 for directories regardless of the mode
  // passed to writeFileSync/mkdirSync, so the group/other bit checks below
  // would always fail on Windows. Skip them there; the symlink and type
  // checks still apply, and the directory is under a process-private root.
  if (
    !fileStat.isFile() ||
    fileStat.isSymbolicLink() ||
    (hasPosixPermissionBits() && (fileStat.mode & 0o077) !== 0)
  ) {
    throw new Error('Bridge grant file permissions are unsafe');
  }
  if (
    !parentStat.isDirectory() ||
    parentStat.isSymbolicLink() ||
    (hasPosixPermissionBits() && (parentStat.mode & 0o077) !== 0)
  ) {
    throw new Error('Bridge grant directory permissions are unsafe');
  }
  if (typeof process.getuid === 'function') {
    const uid = process.getuid();
    if (fileStat.uid !== uid || parentStat.uid !== uid) {
      throw new Error('Bridge grant ownership is unsafe');
    }
  }
  if (fileStat.size <= 0 || fileStat.size > 4_096) throw new Error('Bridge grant file is invalid');
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<BridgeGrantFilePayload>;
  if (
    parsed.version !== 1 ||
    typeof parsed.grantId !== 'string' ||
    typeof parsed.secret !== 'string' ||
    typeof parsed.sessionId !== 'string' ||
    typeof parsed.role !== 'string' ||
    typeof parsed.expiresAt !== 'number' ||
    !Array.isArray(parsed.actions) ||
    parsed.actions.some(
      (action) =>
        typeof action !== 'string' || !ALLOWED_BRIDGE_ACTIONS.has(action as BridgeGrantAction),
    )
  ) {
    throw new Error('Bridge grant file is invalid');
  }
  if (parsed.expiresAt <= Date.now()) throw new Error('Bridge grant expired');
  return parsed as BridgeGrantFilePayload;
}

export function readBridgeGrantScopeFromFile(path: string): {
  grantId: string;
  sessionId: string;
  role: string;
  actions: BridgeGrantAction[];
  expiresAt: number;
} {
  const grant = readGrantFile(path);
  return {
    grantId: grant.grantId,
    sessionId: grant.sessionId,
    role: grant.role,
    actions: [...grant.actions],
    expiresAt: grant.expiresAt,
  };
}

export function signedBridgeHeadersFromFile(
  authFile: string,
  audience: BridgeGrantAudience,
  method: string,
  path: string,
  body: unknown,
  options: { timestamp?: number; nonce?: string } = {},
): Record<string, string> {
  const grant = readGrantFile(authFile);
  const action = bridgeActionForPath(audience, path);
  if (!action || !grant.actions.includes(action)) throw new Error('Bridge grant action is invalid');
  const timestamp = options.timestamp ?? Date.now();
  const nonce = options.nonce ?? randomBytes(18).toString('base64url');
  const secret = Buffer.from(grant.secret, 'base64url');
  const signature = signatureFor(
    secret,
    signingPayload(audience, method, path, timestamp, nonce, body),
  );
  return {
    'x-kory-bridge-grant': grant.grantId,
    'x-kory-bridge-timestamp': String(timestamp),
    'x-kory-bridge-nonce': nonce,
    'x-kory-bridge-signature': signature,
  };
}

export function verifySignedBridgeRequest(
  headers: Headers,
  audience: BridgeGrantAudience,
  method: string,
  path: string,
  body: unknown,
  now = Date.now(),
): VerifiedBridgeGrant | null {
  pruneExpiredGrants(now);
  const action = bridgeActionForPath(audience, path);
  if (!action) return null;
  const grantId = headers.get('x-kory-bridge-grant') ?? '';
  const timestampText = headers.get('x-kory-bridge-timestamp') ?? '';
  const nonce = headers.get('x-kory-bridge-nonce') ?? '';
  const suppliedSignature = headers.get('x-kory-bridge-signature') ?? '';
  const grant = grants.get(grantId);
  if (!grant || !grant.actions.includes(action) || grant.expiresAt <= now) return null;
  if (!/^\d{10,16}$/.test(timestampText) || !/^[a-z0-9_-]{20,80}$/i.test(nonce)) return null;
  const timestamp = Number(timestampText);
  if (!Number.isSafeInteger(timestamp) || Math.abs(now - timestamp) > REQUEST_CLOCK_SKEW_MS)
    return null;
  if (grant.usedNonces.has(nonce)) return null;
  if (!/^[a-z0-9_-]{32,80}$/i.test(suppliedSignature)) return null;
  const expected = signatureFor(
    grant.secret,
    signingPayload(audience, method, path, timestamp, nonce, body),
  );
  const expectedBytes = Buffer.from(expected);
  const suppliedBytes = Buffer.from(suppliedSignature);
  if (
    expectedBytes.length !== suppliedBytes.length ||
    !timingSafeEqual(expectedBytes, suppliedBytes)
  )
    return null;

  const record = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const bodySession = record.sessionId ?? record.session_id;
  const bodyRole = record.role;
  if (bodySession !== grant.sessionId) return null;
  if (bodyRole !== undefined && bodyRole !== grant.role) return null;

  for (const [usedNonce, usedAt] of grant.usedNonces) {
    if (now - usedAt > REQUEST_CLOCK_SKEW_MS) grant.usedNonces.delete(usedNonce);
  }
  if (grant.usedNonces.size >= MAX_USED_NONCES_PER_GRANT) return null;
  grant.usedNonces.set(nonce, now);
  return {
    grantId,
    sessionId: grant.sessionId,
    role: grant.role,
    workspaceRoot: grant.workspaceRoot,
    turn: grant.turn,
    audience,
    action,
    signal: grant.abortController.signal,
  };
}

export function revokeKoryBridgeGrantsForSession(sessionId: string): void {
  for (const [grantId, grant] of grants) {
    if (grant.sessionId !== sessionId) continue;
    grants.delete(grantId);
    grant.abortController.abort();
    grant.artifact.cleanup();
  }
}

function revokeKoryBridgeGrantIds(grantIds: ReadonlySet<string>): void {
  for (const grantId of grantIds) {
    const grant = grants.get(grantId);
    if (!grant) continue;
    grants.delete(grantId);
    grant.abortController.abort();
    grant.artifact.cleanup();
  }
}

export interface KoryBridgeGrantLease {
  readonly sessionId: string;
  readonly role: string;
  grant(actions: readonly BridgeGrantAction[]): BridgeGrantHandle;
  /** Only the invocation's own files, including per-hook grants. */
  grantDirectories(): string[];
  bindToChild(child: Pick<ChildProcess, 'once'>): void;
  cleanup(): void;
}

/** Owns only the capabilities minted for one provider invocation. Concurrent
 * turns in the same session receive distinct grants, so one child exiting can
 * never revoke another child's authorization. */
export function createKoryBridgeGrantLease(sessionId: string, role: string): KoryBridgeGrantLease {
  const grantIds = new Set<string>();
  // The sandbox mount and each CLI config are built independently. Resolve
  // the same action set to the same file inside this invocation only.
  const handles = new Map<string, BridgeGrantHandle>();
  let owner = workspaceScope.getStore();
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    revokeKoryBridgeGrantIds(grantIds);
    handles.clear();
  };
  return {
    sessionId,
    role,
    grantDirectories() {
      return [...handles.values()]
        .filter((handle) => grants.has(handle.grantId))
        .map((handle) => handle.directory);
    },
    grant(actions) {
      if (cleaned) throw new Error('Bridge grant lease is already closed');
      // Some callers construct the lease before entering the turn iterator.
      // Anchor an unbound lease on the first grant, never on a later lookup.
      if (grantIds.size === 0 && !owner) owner = workspaceScope.getStore();
      if (workspaceScope.getStore() !== owner)
        throw new Error('Bridge grant lease belongs to a different turn');
      for (const id of grantIds) {
        if (!grants.has(id)) {
          cleanup();
          throw new Error('Bridge grant lease was revoked');
        }
      }
      const key = JSON.stringify(normalizedActions(actions));
      const existing = handles.get(key);
      if (existing) return existing;
      const handle = Object.freeze(
        getKoryBridgeGrant(sessionId, role, actions, { leaseOwned: true }),
      );
      grantIds.add(handle.grantId);
      handles.set(key, handle);
      return handle;
    },
    bindToChild(child) {
      child.once('close', cleanup);
      child.once('error', cleanup);
    },
    cleanup,
  };
}

export function clearKoryBridgeGrantsForTesting(): void {
  for (const grant of grants.values()) grant.artifact.cleanup();
  grants.clear();
}
