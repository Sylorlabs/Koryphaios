/**
 * Direct ChatGPT plan connection for Codex Auth.
 *
 * Koryphaios registers itself as a user-defined agent with OpenAI's documented
 * "Sign in with ChatGPT" open-source flow, requests the
 * `chatgpt.tokens.use.direct` scope, and stores the issued credentials in a
 * Koryphaios-owned file (0600) that is separate from the Codex CLI login.
 * Inference then goes straight to `https://api.openai.com/v1/responses`.
 *
 * Docs: https://developers.openai.com/siwc/token-sharing-open-source/sign-in
 */

import {
  createHash,
  createPublicKey,
  randomBytes,
  randomUUID,
  verify as verifySignature,
} from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { PROJECT_ROOT } from '../runtime/paths';
import { isMac, isWindows } from '../runtime/platform';
import { providerLog } from '../logger';

export const CHATGPT_DIRECT_AUTH_MARKER = 'chatgpt-direct';
export const CHATGPT_DIRECT_PLAN_SCOPE = 'chatgpt.tokens.use.direct';
export const CHATGPT_DIRECT_SCOPE =
  'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
export const CHATGPT_DIRECT_RESOURCE = 'https://api.openai.com/v1';
export const CHATGPT_AUTH_BASE = 'https://auth.openai.com';
export const CHATGPT_ISSUER = 'https://auth.openai.com';
export const CHATGPT_AUTHORIZE_URL = `${CHATGPT_AUTH_BASE}/api/accounts/authorize`;
export const CHATGPT_TOKEN_URL = `${CHATGPT_AUTH_BASE}/api/accounts/oauth/token`;
export const CHATGPT_OPENID_CONFIG_URL = `${CHATGPT_AUTH_BASE}/.well-known/openid-configuration`;
export const CHATGPT_API_BASE = 'https://api.openai.com/v1';
export const CHATGPT_AGENT_NAME = 'Koryphaios';
export const CHATGPT_USAGE_SETTINGS_URL = 'https://chatgpt.com/settings/usage';

const DYNAMIC_CLIENT_ID = 'dynamic_agent_client';
const DIRECT_LOGIN_TTL_MS = 10 * 60_000;
const ACCESS_TOKEN_REFRESH_MARGIN_MS = 60_000;
const JWKS_CACHE_MS = 5 * 60_000;
const HTTP_TIMEOUT_MS = 15_000;

// ─── Errors ─────────────────────────────────────────────────────────────────

export class ChatgptDirectAuthError extends Error {
  constructor(
    message: string,
    readonly transient = false,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'ChatgptDirectAuthError';
  }
}

// ─── Credential record + storage ────────────────────────────────────────────

export interface ChatgptDirectRecord {
  email?: string;
  issuer: string;
  subject: string;
  client_id: string;
  ext_agent_host_id: string;
  id_token: string;
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  scopes: string[];
  saved_at: string;
  /** Absolute expiry of access_token in ms, derived from expires_in at save time. */
  expires_at?: number;
}

interface DirectCredentialsFile {
  version: 1;
  records: ChatgptDirectRecord[];
}

interface DirectHostFile {
  ext_agent_host_id: string;
}

/** Directory for the Koryphaios-owned direct ChatGPT credential record. */
export function chatgptDirectHomeDir(): string {
  return process.env.KORY_CHATGPT_DIRECT_HOME?.trim() || join(PROJECT_ROOT, '.koryphaios', 'chatgpt-direct');
}

function credentialsFilePath(): string {
  return join(chatgptDirectHomeDir(), 'credentials.json');
}

function hostFilePath(): string {
  return join(chatgptDirectHomeDir(), 'host.json');
}

function writePrivateJsonAtomic(path: string, value: unknown): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* best effort on filesystems without POSIX modes */
  }
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* best effort */
  }
  renameSync(tmp, path);
  try {
    chmodSync(path, 0o600);
  } catch {
    /* best effort */
  }
}

/** Stable opaque host identifier, persisted before the first sign-in. */
export function getOrCreateChatgptHostId(): string {
  const path = hostFilePath();
  try {
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<DirectHostFile>;
      if (
        typeof parsed.ext_agent_host_id === 'string' &&
        parsed.ext_agent_host_id.startsWith('urn:') &&
        parsed.ext_agent_host_id.length > 8
      ) {
        return parsed.ext_agent_host_id;
      }
    }
  } catch {
    /* regenerate a corrupt host file */
  }
  const hostId = `urn:uuid:${randomUUID()}`;
  writePrivateJsonAtomic(path, { ext_agent_host_id: hostId } satisfies DirectHostFile);
  return hostId;
}

export function readChatgptDirectRecords(): ChatgptDirectRecord[] {
  try {
    if (!existsSync(credentialsFilePath())) return [];
    const parsed = JSON.parse(readFileSync(credentialsFilePath(), 'utf8')) as Partial<DirectCredentialsFile>;
    if (!Array.isArray(parsed.records)) return [];
    return parsed.records.filter(
      (record): record is ChatgptDirectRecord =>
        !!record &&
        typeof record === 'object' &&
        typeof record.subject === 'string' &&
        typeof record.client_id === 'string' &&
        typeof record.ext_agent_host_id === 'string' &&
        Array.isArray(record.scopes),
    );
  } catch (error: unknown) {
    providerLog.warn(
      { provider: 'codex-auth', error: error instanceof Error ? error.message : String(error) },
      'Could not read direct ChatGPT credentials',
    );
    return [];
  }
}

/** Most recently saved direct ChatGPT record, if any. */
export function getActiveChatgptDirectRecord(): ChatgptDirectRecord | null {
  return readChatgptDirectRecords()[0] ?? null;
}

function saveChatgptDirectRecord(record: ChatgptDirectRecord): void {
  const others = readChatgptDirectRecords().filter(
    (existing) =>
      !(existing.subject === record.subject && existing.client_id === record.client_id),
  );
  writePrivateJsonAtomic(credentialsFilePath(), {
    version: 1,
    records: [record, ...others],
  } satisfies DirectCredentialsFile);
}

export function hasChatgptDirectPlanUsage(record: Pick<ChatgptDirectRecord, 'scopes'>): boolean {
  return record.scopes.includes(CHATGPT_DIRECT_PLAN_SCOPE);
}

export function hasUsableChatgptDirectTokens(
  record: Pick<ChatgptDirectRecord, 'access_token' | 'refresh_token' | 'expires_at'> | null,
  nowMs = Date.now(),
): boolean {
  if (!record) return false;
  if (record.refresh_token) return true;
  return !!record.access_token && (record.expires_at ?? 0) > nowMs;
}

/** True when a direct ChatGPT connection is signed in with plan usage granted. */
export function hasChatgptDirectConnection(nowMs = Date.now()): boolean {
  const record = getActiveChatgptDirectRecord();
  return !!record && hasChatgptDirectPlanUsage(record) && hasUsableChatgptDirectTokens(record, nowMs);
}

/**
 * Clear access, refresh and ID tokens after sign-out or a terminal refresh
 * error, while keeping the account/client mapping for a later sign-in.
 */
export function clearChatgptDirectTokens(): void {
  const records = readChatgptDirectRecords();
  if (records.length === 0) return;
  const cleared = records.map((record) => ({
    ...record,
    access_token: '',
    refresh_token: '',
    id_token: '',
    expires_in: 0,
    expires_at: 0,
  }));
  writePrivateJsonAtomic(credentialsFilePath(), {
    version: 1,
    records: cleared,
  } satisfies DirectCredentialsFile);
}

/** Test / sign-out helper: forget every direct ChatGPT registration on this host. */
export function resetChatgptDirectCredentialsForTesting(): void {
  if (existsSync(credentialsFilePath())) {
    writePrivateJsonAtomic(credentialsFilePath(), { version: 1, records: [] } satisfies DirectCredentialsFile);
  }
  refreshInFlight = null;
  jwksCache = null;
  for (const attempt of directLoginAttempts.values()) {
    closeDirectAttemptServer(attempt);
  }
  directLoginAttempts.clear();
}

// ─── PKCE + authorize URL ───────────────────────────────────────────────────

export function base64Url(buffer: Buffer): string {
  return buffer
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

export function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

export function buildChatgptAuthorizeUrl(params: {
  redirectUri: string;
  state: string;
  nonce: string;
  codeChallenge: string;
  extAgentHostId: string;
  saved?: Pick<ChatgptDirectRecord, 'client_id' | 'id_token' | 'email'> | null;
}): string {
  const query: Array<[string, string]> = [];
  const saved = params.saved;
  if (saved?.client_id) {
    query.push(['client_id', saved.client_id]);
    if (saved.id_token) query.push(['id_token_hint', saved.id_token]);
    if (saved.email) query.push(['login_hint', saved.email]);
  } else {
    query.push(['client_id', DYNAMIC_CLIENT_ID]);
    query.push(['agent_name_hint', CHATGPT_AGENT_NAME]);
  }
  query.push(
    ['ext_agent_host_id', params.extAgentHostId],
    ['response_type', 'code'],
    ['redirect_uri', params.redirectUri],
    ['scope', CHATGPT_DIRECT_SCOPE],
    ['resource', CHATGPT_DIRECT_RESOURCE],
    ['state', params.state],
    ['nonce', params.nonce],
    ['code_challenge_method', 'S256'],
    ['code_challenge', params.codeChallenge],
  );
  const encoded = query
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join('&');
  return `${CHATGPT_AUTHORIZE_URL}?${encoded}`;
}

// ─── OpenAI error mapping ───────────────────────────────────────────────────

export interface ParsedChatgptError {
  code?: string;
  message?: string;
  detail?: string;
  param?: string;
  type?: string;
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

export function parseChatgptErrorBody(text: string): ParsedChatgptError {
  const trimmed = text.trim();
  if (!trimmed) return {};
  try {
    const json = JSON.parse(trimmed) as Record<string, unknown>;
    if (json && typeof json === 'object') {
      const nested = json.error;
      if (nested && typeof nested === 'object') {
        const err = nested as Record<string, unknown>;
        return {
          code: stringField(err.code),
          message: stringField(err.message),
          param: stringField(err.param),
          type: stringField(err.type),
        };
      }
      if (typeof json.detail === 'string') {
        return { detail: stringField(json.detail), message: stringField(json.message) };
      }
      if (typeof json.message === 'string') return { message: stringField(json.message) };
    }
  } catch {
    /* non-JSON error body: keep bounded diagnostic text */
  }
  return { message: trimmed.slice(0, 400) };
}

export interface ChatgptDirectFailure {
  message: string;
  transient: boolean;
  code?: string;
}

/**
 * Turn a direct-admission or Responses-layer error into a clear user message.
 * ChatGPT plan usage errors stop inference: Koryphaios never silently switches
 * to another billing path or runtime.
 */
export function describeChatgptDirectFailure(input: {
  status?: number;
  code?: string;
  message?: string;
  detail?: string;
  param?: string;
  requestId?: string;
}): ChatgptDirectFailure {
  const code = input.code;
  const reference = input.requestId ? ` [request ${input.requestId}]` : '';
  const upstream = (input.message || input.detail || '').slice(0, 300);
  const withRef = (message: string) => `${message}${reference}`;

  switch (code) {
    case 'subscription_sharing_usage_limit_exceeded':
      return {
        code,
        transient: false,
        message: withRef(
          `ChatGPT plan usage limit reached. Review your usage at ${CHATGPT_USAGE_SETTINGS_URL}. Koryphaios did not switch to another billing path.`,
        ),
      };
    case 'subscription_sharing_usage_unavailable':
    case 'subscription_sharing_user_unavailable':
      return {
        code,
        transient: true,
        message: withRef(
          `ChatGPT plan usage is temporarily unavailable (${code}). Koryphaios kept your sign-in and will retry later.`,
        ),
      };
    case 'subscription_sharing_user_not_eligible':
      return {
        code,
        transient: false,
        message: withRef(
          `ChatGPT plan usage is not available for this ChatGPT account, workspace, or policy (${code}).`,
        ),
      };
    case 'subscription_sharing_unsupported_capability':
      return {
        code,
        transient: false,
        message: withRef(
          `This request uses a feature the ChatGPT plan route does not support${input.param ? ` (${input.param})` : ''}.`,
        ),
      };
    case 'subscription_sharing_route_not_supported':
      return {
        code,
        transient: false,
        message: withRef('The ChatGPT plan route does not support this endpoint or method.'),
      };
    case 'subscription_sharing_invalid_user':
      return {
        code,
        transient: false,
        message: withRef(
          `ChatGPT could not validate the signed-in account (${code}). Sign in again from Settings.`,
        ),
      };
    case 'chatpass_v2_scope_not_authorized':
    case 'chatpass_v2_invalid_authorization_context':
      return {
        code,
        transient: false,
        message: withRef(
          `This ChatGPT sign-in does not authorize ChatGPT plan requests (${code}). Sign in again from Settings and allow ChatGPT plan usage.`,
        ),
      };
    default:
      break;
  }

  if (input.status === 401) {
    return {
      code,
      transient: false,
      message: withRef(
        `ChatGPT rejected the sign-in (HTTP 401)${upstream ? `: ${upstream}` : ''}. Sign in again from Settings and check that ChatGPT plan usage is allowed.`,
      ),
    };
  }
  if (input.status === 403) {
    return {
      code,
      transient: false,
      message: withRef(
        `ChatGPT refused this request (HTTP 403)${upstream ? `: ${upstream}` : ''}.`,
      ),
    };
  }
  if (input.status === 503) {
    return {
      code,
      transient: true,
      message: withRef(
        `ChatGPT direct routing is temporarily unavailable (HTTP 503)${upstream ? `: ${upstream}` : ''}. Koryphaios kept your sign-in and will retry later.`,
      ),
    };
  }
  if (input.status === 429) {
    return {
      code,
      transient: true,
      message: withRef(
        `ChatGPT rate-limited this request (HTTP 429)${upstream ? `: ${upstream}` : ''}.`,
      ),
    };
  }
  const status = input.status !== undefined ? `HTTP ${input.status}` : 'an error';
  const detailPart = code ? ` [${code}]` : '';
  const messagePart = upstream ? `: ${upstream}` : '';
  return {
    code,
    transient: input.status !== undefined && input.status >= 500,
    message: withRef(`ChatGPT request failed (${status}${detailPart})${messagePart}`),
  };
}

// ─── Token endpoint ─────────────────────────────────────────────────────────

export interface ChatgptTokenPayload {
  access_token?: string;
  refresh_token?: string;
  id_token?: string;
  token_type?: string;
  expires_in?: number;
  scope?: string;
  earliest_refresh_at?: string;
  error?: string;
  error_description?: string;
}

const UNUSABLE_REFRESH_CODES = new Set([
  'invalid_grant',
  'invalid_refresh_token',
  'token_expired',
  'refresh_token_expired',
  'refresh_token_invalidated',
  'refresh_token_reused',
]);

function isUnusableRefreshCode(code: string | undefined): boolean {
  return !!code && UNUSABLE_REFRESH_CODES.has(code);
}

function tokenEndpointError(status: number, code?: string, description?: string): ChatgptDirectAuthError {
  if (isUnusableRefreshCode(code)) {
    return new ChatgptDirectAuthError(
      'The ChatGPT sign-in expired or was revoked. Sign in again from Settings.',
      false,
      code,
    );
  }
  if (code === 'invalid_client') {
    return new ChatgptDirectAuthError(
      'ChatGPT rejected this Koryphaios registration (invalid_client). Disconnect and sign in again.',
      false,
      code,
    );
  }
  const transient = status >= 500 || status === 429;
  const detail = description ? `: ${description.slice(0, 200)}` : '';
  return new ChatgptDirectAuthError(
    transient
      ? `ChatGPT auth is temporarily unavailable (HTTP ${status}). Koryphaios kept your sign-in and will retry later.`
      : `ChatGPT sign-in exchange failed (HTTP ${status}${code ? `, ${code}` : ''})${detail}`,
    transient,
    code,
  );
}

async function postChatgptToken(
  form: Record<string, string>,
  fetchImpl: typeof fetch = fetch,
): Promise<ChatgptTokenPayload> {
  let response: Response;
  try {
    response = await fetchImpl(CHATGPT_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (error: unknown) {
    throw new ChatgptDirectAuthError(
      `Could not reach ChatGPT auth: ${error instanceof Error ? error.message : String(error)}`,
      true,
    );
  }
  const text = await response.text().catch(() => '');
  let json: ChatgptTokenPayload = {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === 'object') json = parsed as ChatgptTokenPayload;
  } catch {
    /* fall through to empty payload */
  }
  if (!response.ok) {
    throw tokenEndpointError(
      response.status,
      stringField(json.error),
      stringField(json.error_description),
    );
  }
  return json;
}

function scopesFromTokenPayload(
  payload: ChatgptTokenPayload,
  fallback: readonly string[] = [],
): string[] {
  const raw = stringField(payload.scope);
  if (!raw) return [...fallback];
  return raw.split(/\s+/).filter(Boolean);
}

function buildRecordFromTokenPayload(
  base: Pick<
    ChatgptDirectRecord,
    'email' | 'issuer' | 'subject' | 'client_id' | 'ext_agent_host_id' | 'id_token' | 'refresh_token' | 'scopes'
  >,
  payload: ChatgptTokenPayload,
  nowMs: number,
): ChatgptDirectRecord {
  if (!payload.access_token) {
    throw new ChatgptDirectAuthError('ChatGPT did not return an access token.');
  }
  const expiresIn =
    typeof payload.expires_in === 'number' && Number.isFinite(payload.expires_in) && payload.expires_in > 0
      ? payload.expires_in
      : 3600;
  return {
    ...(base.email ? { email: base.email } : {}),
    issuer: CHATGPT_ISSUER,
    subject: base.subject,
    client_id: base.client_id,
    ext_agent_host_id: base.ext_agent_host_id,
    id_token: payload.id_token || base.id_token || '',
    access_token: payload.access_token,
    refresh_token: payload.refresh_token || base.refresh_token || '',
    token_type: payload.token_type || 'Bearer',
    expires_in: expiresIn,
    scopes: scopesFromTokenPayload(payload, base.scopes),
    saved_at: new Date(nowMs).toISOString(),
    expires_at: nowMs + expiresIn * 1000,
  };
}

// ─── ID token validation (JWKS) ─────────────────────────────────────────────

export interface ChatgptIdTokenClaims {
  sub?: unknown;
  iss?: unknown;
  aud?: unknown;
  exp?: unknown;
  nonce?: unknown;
  email?: unknown;
}

interface JwkSet {
  keys: Array<JsonWebKey & { kid?: string; alg?: string }>;
}

let jwksCache: { uri: string; keys: JwkSet['keys']; fetchedAt: number } | null = null;

async function resolveJwksUri(fetchImpl: typeof fetch): Promise<string> {
  try {
    const res = await fetchImpl(CHATGPT_OPENID_CONFIG_URL, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    if (res.ok) {
      const config = (await res.json()) as { jwks_uri?: unknown };
      if (typeof config.jwks_uri === 'string' && config.jwks_uri.startsWith('https://')) {
        return config.jwks_uri;
      }
    }
  } catch {
    /* fall back to the conventional JWKS location */
  }
  return `${CHATGPT_AUTH_BASE}/.well-known/jwks.json`;
}

async function getChatgptJwks(
  kid: string | undefined,
  fetchImpl: typeof fetch,
  force = false,
): Promise<JwkSet['keys']> {
  const now = Date.now();
  if (!force && jwksCache && now - jwksCache.fetchedAt < JWKS_CACHE_MS) {
    if (!kid || jwksCache.keys.some((key) => !key.kid || key.kid === kid)) return jwksCache.keys;
  }
  const uri = jwksCache?.uri ?? (await resolveJwksUri(fetchImpl));
  let res: Response;
  try {
    res = await fetchImpl(uri, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (error: unknown) {
    throw new ChatgptDirectAuthError(
      `Could not fetch ChatGPT signing keys: ${error instanceof Error ? error.message : String(error)}`,
      true,
    );
  }
  if (!res.ok) {
    throw new ChatgptDirectAuthError(`Could not fetch ChatGPT signing keys (HTTP ${res.status}).`, res.status >= 500);
  }
  const body = (await res.json().catch(() => null)) as JwkSet | null;
  const keys = Array.isArray(body?.keys) ? body!.keys : [];
  if (keys.length === 0) {
    throw new ChatgptDirectAuthError('ChatGPT published no signing keys.');
  }
  jwksCache = { uri, keys, fetchedAt: now };
  return keys;
}

export function validateChatgptIdTokenClaims(
  claims: ChatgptIdTokenClaims,
  expected: { issuer: string; audience: string; nonce?: string; nowMs?: number },
): { ok: true; sub: string; email?: string } | { ok: false; error: string } {
  if (claims.iss !== expected.issuer) {
    return { ok: false, error: 'ChatGPT ID token issuer is invalid.' };
  }
  const aud = claims.aud;
  const audienceOk =
    typeof aud === 'string'
      ? aud === expected.audience
      : Array.isArray(aud) && aud.includes(expected.audience);
  if (!audienceOk) {
    return { ok: false, error: 'ChatGPT ID token audience does not match this registration.' };
  }
  const exp = typeof claims.exp === 'number' ? claims.exp : undefined;
  if (exp === undefined || exp * 1000 <= (expected.nowMs ?? Date.now())) {
    return { ok: false, error: 'ChatGPT ID token is expired.' };
  }
  if (expected.nonce !== undefined && claims.nonce !== expected.nonce) {
    return { ok: false, error: 'ChatGPT ID token nonce does not match this sign-in attempt.' };
  }
  const sub = stringField(claims.sub);
  if (!sub) return { ok: false, error: 'ChatGPT ID token has no subject.' };
  return { ok: true, sub, ...(stringField(claims.email) ? { email: stringField(claims.email) } : {}) };
}

function decodeJwt(token: string): {
  header: { alg?: string; kid?: string };
  payload: ChatgptIdTokenClaims;
  signingInput: string;
  signature: Buffer;
} {
  const parts = token.split('.');
  if (parts.length !== 3) throw new ChatgptDirectAuthError('ChatGPT returned a malformed ID token.');
  try {
    const header = JSON.parse(Buffer.from(parts[0]!, 'base64url').toString('utf8')) as {
      alg?: string;
      kid?: string;
    };
    const payload = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8')) as ChatgptIdTokenClaims;
    const signature = Buffer.from(parts[2]!, 'base64url');
    return { header, payload, signingInput: `${parts[0]}.${parts[1]}`, signature };
  } catch {
    throw new ChatgptDirectAuthError('ChatGPT returned a malformed ID token.');
  }
}

/** Verify the ID token signature against OpenAI's JWKS and validate its claims. */
export async function validateChatgptIdToken(
  token: string,
  expected: { issuer: string; audience: string; nonce?: string; nowMs?: number },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{ sub: string; email?: string; claims: ChatgptIdTokenClaims }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const decoded = decodeJwt(token);
  const alg = decoded.header.alg;
  if (alg !== 'RS256' && alg !== 'ES256') {
    throw new ChatgptDirectAuthError(`Unsupported ChatGPT ID token algorithm (${alg ?? 'missing'}).`);
  }
  let keys = await getChatgptJwks(decoded.header.kid, fetchImpl);
  let candidates = keys.filter(
    (key) => (!decoded.header.kid || key.kid === decoded.header.kid) && (!key.use || key.use === 'sig'),
  );
  if (candidates.length === 0) {
    keys = await getChatgptJwks(decoded.header.kid, fetchImpl, true);
    candidates = keys.filter(
      (key) => (!decoded.header.kid || key.kid === decoded.header.kid) && (!key.use || key.use === 'sig'),
    );
  }
  if (candidates.length === 0) {
    throw new ChatgptDirectAuthError('ChatGPT did not publish a matching ID token signing key.');
  }
  const data = Buffer.from(decoded.signingInput);
  let verified = false;
  for (const jwk of candidates) {
    try {
      if (alg === 'RS256' && jwk.kty === 'RSA') {
        const key = createPublicKey({ key: jwk, format: 'jwk' });
        verified = verifySignature('RSA-SHA256', data, key, decoded.signature);
      } else if (alg === 'ES256' && jwk.kty === 'EC') {
        const key = createPublicKey({ key: jwk, format: 'jwk' });
        verified = verifySignature(
          'sha256',
          data,
          { key, dsaEncoding: 'ieee-p1363' },
          decoded.signature,
        );
      }
    } catch {
      verified = false;
    }
    if (verified) break;
  }
  if (!verified) throw new ChatgptDirectAuthError('ChatGPT ID token signature is invalid.');
  const validated = validateChatgptIdTokenClaims(decoded.payload, expected);
  if (!validated.ok) throw new ChatgptDirectAuthError(validated.error);
  return {
    sub: validated.sub,
    ...(validated.email ? { email: validated.email } : {}),
    claims: decoded.payload,
  };
}

// ─── Token refresh + access token ───────────────────────────────────────────

let refreshInFlight: Promise<ChatgptDirectRecord> | null = null;

export async function refreshChatgptDirectCredentials(
  options: { fetchImpl?: typeof fetch; nowMs?: number } = {},
): Promise<ChatgptDirectRecord> {
  if (refreshInFlight) return refreshInFlight;
  const run = runRefresh(options).finally(() => {
    if (refreshInFlight === run) refreshInFlight = null;
  });
  refreshInFlight = run;
  return run;
}

async function runRefresh(options: {
  fetchImpl?: typeof fetch;
  nowMs?: number;
}): Promise<ChatgptDirectRecord> {
  const record = getActiveChatgptDirectRecord();
  if (!record || !record.refresh_token) {
    throw new ChatgptDirectAuthError(
      'The ChatGPT sign-in expired. Sign in again from Settings.',
      false,
      'refresh_token_missing',
    );
  }
  try {
    const payload = await postChatgptToken(
      {
        grant_type: 'refresh_token',
        client_id: record.client_id,
        refresh_token: record.refresh_token,
        resource: CHATGPT_DIRECT_RESOURCE,
      },
      options.fetchImpl,
    );
    const next = buildRecordFromTokenPayload(record, payload, options.nowMs ?? Date.now());
    saveChatgptDirectRecord(next);
    return next;
  } catch (error: unknown) {
    if (error instanceof ChatgptDirectAuthError && !error.transient && isUnusableRefreshCode(error.code)) {
      clearChatgptDirectTokens();
    }
    throw error;
  }
}

/**
 * Return a valid access token for the direct ChatGPT connection, refreshing it
 * when it is near expiry or when `forceRefresh` is set (for example after a
 * 401). Refreshes are serialized so a rotating refresh token is never raced.
 */
export async function getChatgptDirectAccessToken(
  options: { fetchImpl?: typeof fetch; nowMs?: number; forceRefresh?: boolean } = {},
): Promise<{ accessToken: string; record: ChatgptDirectRecord }> {
  const now = options.nowMs ?? Date.now();
  let record = getActiveChatgptDirectRecord();
  if (!record) {
    throw new ChatgptDirectAuthError(
      'Not signed in with a ChatGPT plan connection. Sign in from Settings.',
      false,
      'not_signed_in',
    );
  }
  if (!hasChatgptDirectPlanUsage(record)) {
    throw new ChatgptDirectAuthError(
      'ChatGPT plan usage is not enabled for this sign-in. Sign in again and allow ChatGPT plan usage, or configure another billing path.',
      false,
      'chatgpt_plan_usage_not_enabled',
    );
  }
  if (
    !options.forceRefresh &&
    record.access_token &&
    (record.expires_at ?? 0) > now + ACCESS_TOKEN_REFRESH_MARGIN_MS
  ) {
    return { accessToken: record.access_token, record };
  }
  if (options.forceRefresh && !record.refresh_token) {
    throw new ChatgptDirectAuthError(
      'The ChatGPT sign-in expired. Sign in again from Settings.',
      false,
      'refresh_token_missing',
    );
  }
  record = await refreshChatgptDirectCredentials(options);
  if (!record.access_token) {
    throw new ChatgptDirectAuthError('The ChatGPT sign-in expired. Sign in again from Settings.');
  }
  if (!hasChatgptDirectPlanUsage(record)) {
    throw new ChatgptDirectAuthError(
      'ChatGPT plan usage is not enabled for this sign-in. Sign in again and allow ChatGPT plan usage, or configure another billing path.',
      false,
      'chatgpt_plan_usage_not_enabled',
    );
  }
  return { accessToken: record.access_token, record };
}

// ─── Model catalog ──────────────────────────────────────────────────────────

export interface ChatgptDirectModelRow {
  slug: string;
  display_name?: string;
  visibility?: string;
}

/** Rows the account may show in the picker (`visibility: "list"`), server order kept. */
export function filterChatgptDirectModels(rows: unknown): ChatgptDirectModelRow[] {
  if (!Array.isArray(rows)) return [];
  return rows.filter(
    (row): row is ChatgptDirectModelRow =>
      !!row &&
      typeof row === 'object' &&
      typeof (row as { slug?: unknown }).slug === 'string' &&
      (row as { slug: string }).slug.trim().length > 0 &&
      (row as { visibility?: unknown }).visibility === 'list',
  );
}

export async function fetchChatgptDirectModels(
  accessToken: string,
  options: { fetchImpl?: typeof fetch; baseUrl?: string } = {},
): Promise<ChatgptDirectModelRow[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const base = (options.baseUrl ?? CHATGPT_API_BASE).replace(/\/+$/, '');
  let response: Response;
  try {
    response = await fetchImpl(`${base}/models`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
  } catch (error: unknown) {
    throw new ChatgptDirectAuthError(
      `Could not reach ChatGPT models: ${error instanceof Error ? error.message : String(error)}`,
      true,
    );
  }
  const text = await response.text().catch(() => '');
  if (!response.ok) {
    const failure = describeChatgptDirectHttpFailure(response.status, text, response.headers.get('x-request-id'));
    throw new ChatgptDirectAuthError(failure.message, failure.transient, failure.code);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ChatgptDirectAuthError('ChatGPT returned an invalid model list.');
  }
  const rows = (parsed as { models?: unknown } | null)?.models;
  if (!Array.isArray(rows)) {
    throw new ChatgptDirectAuthError('ChatGPT returned an unexpected model list.');
  }
  return filterChatgptDirectModels(rows);
}

/** Map a failed HTTP response to a bounded user message and log the diagnostic. */
export function describeChatgptDirectHttpFailure(
  status: number,
  bodyText: string,
  requestId?: string | null,
): ChatgptDirectFailure {
  const parsed = parseChatgptErrorBody(bodyText);
  const failure = describeChatgptDirectFailure({
    status,
    ...parsed,
    ...(requestId ? { requestId } : {}),
  });
  providerLog.warn(
    {
      provider: 'codex-auth',
      status,
      code: parsed.code,
      param: parsed.param,
      type: parsed.type,
      requestId: requestId ?? undefined,
      bodyBytes: bodyText.length,
    },
    'Direct ChatGPT request failed',
  );
  return failure;
}

// ─── Browser sign-in (loopback OAuth + PKCE) ────────────────────────────────

interface DirectLoginAttempt {
  id: string;
  createdAt: number;
  expiresAt: number;
  status: 'pending' | 'complete' | 'error';
  error?: string;
  redirectUri: string;
  state: string;
  nonce: string;
  verifier: string;
  expectedClientId?: string;
  returningRecord?: ChatgptDirectRecord;
  record?: ChatgptDirectRecord;
  server: Server;
  timer?: ReturnType<typeof setTimeout>;
}

const directLoginAttempts = new Map<string, DirectLoginAttempt>();

function closeDirectAttemptServer(attempt: DirectLoginAttempt): void {
  if (attempt.timer) clearTimeout(attempt.timer);
  try {
    attempt.server.close();
  } catch {
    /* already closed */
  }
}

function failDirectAttempt(attempt: DirectLoginAttempt, error: string): void {
  attempt.status = 'error';
  attempt.error = error;
  closeDirectAttemptServer(attempt);
}

function pruneDirectLoginAttempts(now = Date.now()): void {
  for (const [id, attempt] of directLoginAttempts) {
    if (now - attempt.createdAt <= DIRECT_LOGIN_TTL_MS) continue;
    if (attempt.status === 'pending') {
      failDirectAttempt(attempt, 'ChatGPT sign-in expired. Start again.');
    }
    directLoginAttempts.delete(id);
  }
}

function respondHtml(res: ServerResponse, status: number, title: string, message: string): void {
  const escape = (value: string) =>
    value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(
    `<!doctype html><html><head><meta charset="utf-8"><title>${escape(title)}</title></head>` +
      `<body style="font-family:system-ui,sans-serif;padding:32px;line-height:1.5">` +
      `<h1 style="font-size:18px">${escape(title)}</h1><p>${escape(message)}</p></body></html>`,
  );
}

async function handleDirectCallback(
  attempt: DirectLoginAttempt,
  req: IncomingMessage,
  res: ServerResponse,
  fetchImpl?: typeof fetch,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (req.method !== 'GET' || url.pathname !== '/auth/callback') {
    respondHtml(res, 404, 'Not found', 'This is not the Koryphaios sign-in callback.');
    return;
  }
  const params = url.searchParams;
  if (params.get('state') !== attempt.state) {
    const error = 'ChatGPT sign-in returned an invalid state. Start sign-in again.';
    failDirectAttempt(attempt, error);
    respondHtml(res, 400, 'ChatGPT sign-in failed', error);
    return;
  }
  const oauthError = params.get('error');
  if (oauthError) {
    const error =
      oauthError === 'access_denied'
        ? 'ChatGPT plan consent was declined. Koryphaios did not switch to another billing path. Sign in again and allow ChatGPT plan usage.'
        : `ChatGPT sign-in was not approved: ${params.get('error_description') || oauthError}.`;
    failDirectAttempt(attempt, error);
    respondHtml(res, 400, 'ChatGPT sign-in not approved', error);
    return;
  }
  const code = params.get('code');
  if (!code) {
    const error = 'ChatGPT sign-in returned no authorization code.';
    failDirectAttempt(attempt, error);
    respondHtml(res, 400, 'ChatGPT sign-in failed', error);
    return;
  }
  const callbackClientId = params.get('client_id')?.trim() || undefined;
  let clientId: string;
  if (attempt.expectedClientId) {
    if (callbackClientId && callbackClientId !== attempt.expectedClientId) {
      const error =
        'ChatGPT returned a different app registration for this account. Koryphaios did not replace the saved registration.';
      failDirectAttempt(attempt, error);
      respondHtml(res, 400, 'ChatGPT sign-in failed', error);
      return;
    }
    clientId = attempt.expectedClientId;
  } else {
    if (!callbackClientId || callbackClientId === DYNAMIC_CLIENT_ID) {
      const error = 'ChatGPT registration did not return an issued client ID. Sign in again.';
      failDirectAttempt(attempt, error);
      respondHtml(res, 400, 'ChatGPT sign-in failed', error);
      return;
    }
    clientId = callbackClientId;
  }

  try {
    const payload = await postChatgptToken(
      {
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        code_verifier: attempt.verifier,
        redirect_uri: attempt.redirectUri,
        resource: CHATGPT_DIRECT_RESOURCE,
      },
      fetchImpl,
    );
    if (!payload.id_token) {
      throw new ChatgptDirectAuthError('ChatGPT did not return an ID token.');
    }
    const identity = await validateChatgptIdToken(
      payload.id_token,
      { issuer: CHATGPT_ISSUER, audience: clientId, nonce: attempt.nonce },
      fetchImpl ? { fetchImpl } : {},
    );
    const returning = attempt.returningRecord;
    if (returning && returning.subject && returning.subject !== identity.sub) {
      throw new ChatgptDirectAuthError(
        'ChatGPT signed in a different account than the saved direct connection. Koryphaios kept the saved connection unchanged.',
      );
    }
    const hostId = getOrCreateChatgptHostId();
    const record = buildRecordFromTokenPayload(
      {
        email: identity.email ?? returning?.email,
        issuer: CHATGPT_ISSUER,
        subject: identity.sub,
        client_id: clientId,
        ext_agent_host_id: hostId,
        id_token: payload.id_token,
        refresh_token: '',
        scopes: [],
      },
      payload,
      Date.now(),
    );
    saveChatgptDirectRecord(record);
    attempt.record = record;
    attempt.status = 'complete';
    closeDirectAttemptServer(attempt);
    providerLog.info(
      { provider: 'codex-auth', planUsageEnabled: hasChatgptDirectPlanUsage(record) },
      'Direct ChatGPT sign-in completed',
    );
    respondHtml(
      res,
      200,
      'ChatGPT sign-in complete',
      'You can close this window and return to Koryphaios.',
    );
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : 'ChatGPT sign-in could not be completed.';
    failDirectAttempt(attempt, message);
    providerLog.warn(
      { provider: 'codex-auth', error: message.slice(0, 200) },
      'Direct ChatGPT sign-in failed',
    );
    respondHtml(res, 400, 'ChatGPT sign-in failed', message);
  }
}

/** Open the system browser without a shell. Never throws. */
export function openChatgptDirectBrowser(url: string): boolean {
  try {
    let command: string;
    let args: string[];
    if (isMac()) {
      command = 'open';
      args = [url];
    } else if (isWindows()) {
      command = 'cmd.exe';
      args = ['/c', 'start', '', url];
    } else {
      command = 'xdg-open';
      args = [url];
    }
    const child = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true });
    child.on('error', () => {
      providerLog.warn({ provider: 'codex-auth' }, 'Could not open the system browser for ChatGPT sign-in');
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export interface ChatgptDirectLoginStart {
  loginId: string;
  url: string;
  expiresAt: number;
}

/**
 * Start Koryphaios' direct ChatGPT sign-in. New accounts register Koryphaios
 * (`dynamic_agent_client`); a saved registration is reused with its issued
 * client ID, retained ID token hint and email hint.
 */
export async function startChatgptDirectAuth(
  options: { openBrowser?: (url: string) => boolean | void; fetchImpl?: typeof fetch } = {},
): Promise<ChatgptDirectLoginStart> {
  pruneDirectLoginAttempts();
  const hostId = getOrCreateChatgptHostId();
  const saved = getActiveChatgptDirectRecord();
  const returning = saved && saved.client_id ? saved : null;
  const pkce = createPkcePair();
  const state = base64Url(randomBytes(32));
  const nonce = base64Url(randomBytes(32));
  const id = randomBytes(12).toString('hex');
  const now = Date.now();
  const fetchImpl = options.fetchImpl;

  let attempt!: DirectLoginAttempt;
  const server = createServer((req, res) => {
    void handleDirectCallback(attempt, req, res, fetchImpl);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new ChatgptDirectAuthError('Could not open the local ChatGPT sign-in callback.');
  }
  attempt = {
    id,
    createdAt: now,
    expiresAt: now + DIRECT_LOGIN_TTL_MS,
    status: 'pending',
    redirectUri: `http://127.0.0.1:${address.port}/auth/callback`,
    state,
    nonce,
    verifier: pkce.verifier,
    ...(returning
      ? {
          expectedClientId: returning.client_id,
          returningRecord: returning,
        }
      : {}),
    server,
  };
  directLoginAttempts.set(id, attempt);
  attempt.timer = setTimeout(() => {
    if (attempt.status === 'pending') failDirectAttempt(attempt, 'ChatGPT sign-in expired. Start again.');
  }, DIRECT_LOGIN_TTL_MS);
  attempt.timer.unref?.();

  const url = buildChatgptAuthorizeUrl({
    redirectUri: attempt.redirectUri,
    state,
    nonce,
    codeChallenge: pkce.challenge,
    extAgentHostId: hostId,
    saved: returning,
  });
  try {
    const opened = options.openBrowser ? options.openBrowser(url) : openChatgptDirectBrowser(url);
    if (opened === false) {
      providerLog.warn({ provider: 'codex-auth' }, 'Could not open the system browser for direct ChatGPT sign-in');
    }
  } catch {
    providerLog.warn({ provider: 'codex-auth' }, 'Could not open the system browser for direct ChatGPT sign-in');
  }
  return { loginId: id, url, expiresAt: attempt.expiresAt };
}

export type ChatgptDirectLoginPoll =
  | { status: 'pending' }
  | { status: 'complete'; record: ChatgptDirectRecord }
  | { status: 'error'; error: string };

/** Poll a direct ChatGPT sign-in attempt started by startChatgptDirectAuth. */
export function pollChatgptDirectLogin(loginId: string): ChatgptDirectLoginPoll {
  const attempt = directLoginAttempts.get(loginId);
  if (!attempt) {
    return { status: 'error', error: 'ChatGPT sign-in session not found. Start sign-in again.' };
  }
  if (attempt.status === 'pending' && Date.now() > attempt.expiresAt) {
    failDirectAttempt(attempt, 'ChatGPT sign-in expired. Start again.');
  }
  if (attempt.status === 'pending') return { status: 'pending' };
  if (attempt.status === 'error') {
    return { status: 'error', error: attempt.error ?? 'ChatGPT sign-in failed.' };
  }
  if (!attempt.record) {
    return { status: 'error', error: 'ChatGPT sign-in did not produce credentials.' };
  }
  return { status: 'complete', record: attempt.record };
}

export function isChatgptDirectLoginAttempt(loginId: string): boolean {
  return directLoginAttempts.has(loginId);
}

export function releaseChatgptDirectLogin(loginId: string): void {
  const attempt = directLoginAttempts.get(loginId);
  if (!attempt) return;
  closeDirectAttemptServer(attempt);
  directLoginAttempts.delete(loginId);
}

// ─── Sign-out / revocation ──────────────────────────────────────────────────

/**
 * Revoke the renewable session with OpenAI (best effort, bounded) and clear
 * local tokens. Keeps the account/client mapping and host ID for re-sign-in.
 */
export async function disconnectChatgptDirect(
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{ revoked: boolean; error?: string }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const record = getActiveChatgptDirectRecord();
  if (!record) return { revoked: true };
  let revoked = true;
  let error: string | undefined;
  if (record.refresh_token && record.client_id) {
    try {
      const configRes = await fetchImpl(CHATGPT_OPENID_CONFIG_URL, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
      });
      const config = configRes.ok
        ? ((await configRes.json()) as { revocation_endpoint?: unknown })
        : null;
      const endpoint =
        typeof config?.revocation_endpoint === 'string' && config.revocation_endpoint.startsWith('https://')
          ? config.revocation_endpoint
          : undefined;
      if (!endpoint) {
        revoked = false;
        error = 'ChatGPT revocation endpoint was not advertised.';
      } else {
        const res = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
          },
          body: new URLSearchParams({
            token: record.refresh_token,
            token_type_hint: 'refresh_token',
            client_id: record.client_id,
          }).toString(),
          signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
        });
        if (!res.ok) {
          revoked = false;
          error = `ChatGPT revocation failed (HTTP ${res.status}).`;
        }
      }
    } catch (err: unknown) {
      revoked = false;
      error = err instanceof Error ? err.message : 'ChatGPT revocation failed.';
    }
  }
  clearChatgptDirectTokens();
  if (!revoked) {
    providerLog.warn(
      { provider: 'codex-auth', error: error?.slice(0, 160) },
      'Direct ChatGPT session revocation was not confirmed; local tokens cleared',
    );
  }
  return { revoked, ...(error ? { error } : {}) };
}
