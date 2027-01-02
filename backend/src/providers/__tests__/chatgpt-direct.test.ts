import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProviderConfig } from '@koryphaios/shared';
import type { ProviderEvent, StreamRequest } from '../types';
import {
  CHATGPT_AUTHORIZE_URL,
  CHATGPT_DIRECT_AUTH_MARKER,
  CHATGPT_DIRECT_PLAN_SCOPE,
  CHATGPT_DIRECT_RESOURCE,
  CHATGPT_DIRECT_SCOPE,
  CHATGPT_ISSUER,
  CHATGPT_OPENID_CONFIG_URL,
  CHATGPT_TOKEN_URL,
  CHATGPT_USAGE_SETTINGS_URL,
  ChatgptDirectAuthError,
  buildChatgptAuthorizeUrl,
  chatgptDirectHomeDir,
  createPkcePair,
  describeChatgptDirectFailure,
  fetchChatgptDirectModels,
  filterChatgptDirectModels,
  getActiveChatgptDirectRecord,
  getChatgptDirectAccessToken,
  getOrCreateChatgptHostId,
  hasChatgptDirectPlanUsage,
  pollChatgptDirectLogin,
  refreshChatgptDirectCredentials,
  releaseChatgptDirectLogin,
  resetChatgptDirectCredentialsForTesting,
  startChatgptDirectAuth,
  validateChatgptIdToken,
  validateChatgptIdTokenClaims,
  type ChatgptDirectRecord,
} from '../chatgpt-direct-auth';
import {
  KORY_TOOL_NAMESPACE,
  buildChatgptResponsesRequest,
  resolveResponsesToolCallName,
  streamChatgptDirectResponses,
} from '../chatgpt-direct-responses';
import { CodexAuthProvider, chatgptDirectModelDefinition } from '../codex-auth';

// ─── Test helpers ───────────────────────────────────────────────────────────

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicJwk = {
  ...(publicKey.export({ format: 'jwk' }) as Record<string, unknown>),
  kid: 'test-key-1',
  use: 'sig',
  alg: 'RS256',
};
const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

function base64url(value: string | Buffer): string {
  return Buffer.from(value)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function signIdToken(claims: Record<string, unknown>, kid = 'test-key-1'): string {
  const header = base64url(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' }));
  const body = base64url(JSON.stringify(claims));
  const signature = cryptoSign('RSA-SHA256', Buffer.from(`${header}.${body}`), privatePem);
  return `${header}.${body}.${base64url(signature)}`;
}

function jsonResponse(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function sseResponse(events: Array<Record<string, unknown>>): Response {
  const text = events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join('');
  return new Response(text, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

async function waitForPoll(loginId: string) {
  let poll = pollChatgptDirectLogin(loginId);
  for (let i = 0; i < 200 && poll.status === 'pending'; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    poll = pollChatgptDirectLogin(loginId);
  }
  return poll;
}

function writeDirectRecord(record: Partial<ChatgptDirectRecord> = {}): ChatgptDirectRecord {
  const full: ChatgptDirectRecord = {
    email: 'user@example.com',
    issuer: CHATGPT_ISSUER,
    subject: 'user-sub-1',
    client_id: 'oaiapp_saved_1',
    ext_agent_host_id: 'urn:uuid:host-1',
    id_token: 'id-token',
    access_token: 'access-token-1',
    refresh_token: 'refresh-token-1',
    token_type: 'Bearer',
    expires_in: 3600,
    scopes: [CHATGPT_DIRECT_PLAN_SCOPE, 'openid', 'offline_access'],
    saved_at: new Date().toISOString(),
    expires_at: Date.now() + 3600_000,
    ...record,
  };
  writeFileSync(
    join(chatgptDirectHomeDir(), 'credentials.json'),
    JSON.stringify({ version: 1, records: [full] }),
    { encoding: 'utf8', mode: 0o600 },
  );
  return full;
}

function makeStreamRequest(overrides: Partial<StreamRequest> = {}): StreamRequest {
  return {
    model: 'gpt-6.1-sol',
    systemPrompt: 'You are Kory.',
    messages: [{ role: 'user', content: 'Hello' }],
    tools: [
      {
        name: 'rename_session',
        description: 'Rename the chat',
        inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
      },
      {
        name: 'kory__read_file',
        description: 'Read a file',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      },
    ],
    ...overrides,
  };
}

async function collect(events: AsyncGenerator<ProviderEvent>): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

function directProviderConfig(): ProviderConfig {
  return {
    name: 'codex-auth',
    authToken: CHATGPT_DIRECT_AUTH_MARKER,
    disabled: false,
  } as ProviderConfig;
}

let homeDir = '';
const originalHome = process.env.KORY_CHATGPT_DIRECT_HOME;

beforeEach(() => {
  homeDir = mkdtempSync(join(tmpdir(), 'kory-chatgpt-direct-'));
  process.env.KORY_CHATGPT_DIRECT_HOME = homeDir;
  resetChatgptDirectCredentialsForTesting();
});

afterAll(() => {
  if (originalHome === undefined) delete process.env.KORY_CHATGPT_DIRECT_HOME;
  else process.env.KORY_CHATGPT_DIRECT_HOME = originalHome;
  rmSync(homeDir, { recursive: true, force: true });
});

// ─── Authorize URL + PKCE ───────────────────────────────────────────────────

describe('direct ChatGPT authorize flow', () => {
  it('builds the documented new-registration URL with PKCE and required scopes', () => {
    const { verifier, challenge } = createPkcePair();
    expect(challenge).toBe(base64url(createHash('sha256').update(verifier).digest()));
    const url = new URL(
      buildChatgptAuthorizeUrl({
        redirectUri: 'http://127.0.0.1:1455/auth/callback',
        state: 'state-1',
        nonce: 'nonce-1',
        codeChallenge: challenge,
        extAgentHostId: 'urn:uuid:host-1',
      }),
    );
    expect(`${url.origin}${url.pathname}`).toBe(CHATGPT_AUTHORIZE_URL);
    expect(url.searchParams.get('client_id')).toBe('dynamic_agent_client');
    expect(url.searchParams.get('agent_name_hint')).toBe('Koryphaios');
    expect(url.searchParams.get('ext_agent_host_id')).toBe('urn:uuid:host-1');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:1455/auth/callback');
    expect(url.searchParams.get('scope')).toBe(CHATGPT_DIRECT_SCOPE);
    expect(url.searchParams.get('scope')).toContain('chatgpt.tokens.use.direct');
    expect(url.searchParams.get('resource')).toBe(CHATGPT_DIRECT_RESOURCE);
    expect(url.searchParams.get('state')).toBe('state-1');
    expect(url.searchParams.get('nonce')).toBe('nonce-1');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toBe(challenge);
  });

  it('reuses a saved registration with client id and login hints only', () => {
    const url = new URL(
      buildChatgptAuthorizeUrl({
        redirectUri: 'http://127.0.0.1:1455/auth/callback',
        state: 's',
        nonce: 'n',
        codeChallenge: 'c',
        extAgentHostId: 'urn:uuid:host-1',
        saved: { client_id: 'oaiapp_saved_1', id_token: 'saved-id-token', email: 'user@example.com' },
      }),
    );
    expect(url.searchParams.get('client_id')).toBe('oaiapp_saved_1');
    expect(url.searchParams.get('id_token_hint')).toBe('saved-id-token');
    expect(url.searchParams.get('login_hint')).toBe('user@example.com');
    expect(url.searchParams.get('agent_name_hint')).toBeNull();
  });

  it('persists one stable host id before sign-in', () => {
    const first = getOrCreateChatgptHostId();
    expect(first.startsWith('urn:uuid:')).toBe(true);
    expect(getOrCreateChatgptHostId()).toBe(first);
    expect(existsSync(join(chatgptDirectHomeDir(), 'host.json'))).toBe(true);
  });
});

// ─── ID token validation ────────────────────────────────────────────────────

describe('ID token validation', () => {
  const baseClaims = {
    sub: 'user-sub-1',
    iss: CHATGPT_ISSUER,
    aud: 'oaiapp_1',
    exp: Math.floor(Date.now() / 1000) + 3600,
    nonce: 'nonce-1',
    email: 'user@example.com',
  };

  const mockJwksFetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === CHATGPT_OPENID_CONFIG_URL) {
      return jsonResponse({ jwks_uri: 'https://auth.openai.com/.well-known/jwks.json' });
    }
    if (url === 'https://auth.openai.com/.well-known/jwks.json') {
      return jsonResponse({ keys: [publicJwk] });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;

  it('verifies the signature and claims against the published JWKS', async () => {
    resetChatgptDirectCredentialsForTesting();
    const result = await validateChatgptIdToken(
      signIdToken(baseClaims),
      { issuer: CHATGPT_ISSUER, audience: 'oaiapp_1', nonce: 'nonce-1' },
      { fetchImpl: mockJwksFetch },
    );
    expect(result.sub).toBe('user-sub-1');
    expect(result.email).toBe('user@example.com');
  });

  it('rejects a tampered token, wrong nonce, wrong audience and expired token', async () => {
    const token = signIdToken(baseClaims);
    const [header, body, signature] = token.split('.');
    const tampered = `${header}.${base64url(JSON.stringify({ ...baseClaims, sub: 'other' }))}.${signature}`;
    await expect(
      validateChatgptIdToken(
        tampered,
        { issuer: CHATGPT_ISSUER, audience: 'oaiapp_1', nonce: 'nonce-1' },
        { fetchImpl: mockJwksFetch },
      ),
    ).rejects.toThrow('signature is invalid');

    expect(
      validateChatgptIdTokenClaims(baseClaims, {
        issuer: CHATGPT_ISSUER,
        audience: 'oaiapp_1',
        nonce: 'other-nonce',
      }),
    ).toEqual({ ok: false, error: 'ChatGPT ID token nonce does not match this sign-in attempt.' });

    expect(
      validateChatgptIdTokenClaims(baseClaims, {
        issuer: CHATGPT_ISSUER,
        audience: 'oaiapp_other',
        nonce: 'nonce-1',
      }),
    ).toEqual({ ok: false, error: 'ChatGPT ID token audience does not match this registration.' });

    expect(
      validateChatgptIdTokenClaims(
        { ...baseClaims, exp: Math.floor(Date.now() / 1000) - 10 },
        { issuer: CHATGPT_ISSUER, audience: 'oaiapp_1', nonce: 'nonce-1' },
      ),
    ).toEqual({ ok: false, error: 'ChatGPT ID token is expired.' });
    void body;
  });
});

// ─── Loopback sign-in, storage, returning sign-in ───────────────────────────

describe('direct ChatGPT sign-in', () => {
  it('registers Koryphaios, exchanges the code and stores private credentials', async () => {
    const seenTokenForms: Array<Record<string, string>> = [];
    let nonce = '';
    let authorizeUrl = '';
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === CHATGPT_OPENID_CONFIG_URL) {
        return jsonResponse({ jwks_uri: 'https://auth.openai.com/.well-known/jwks.json' });
      }
      if (url === 'https://auth.openai.com/.well-known/jwks.json') {
        return jsonResponse({ keys: [publicJwk] });
      }
      if (url === CHATGPT_TOKEN_URL) {
        const form = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')));
        seenTokenForms.push(form);
        const id_token = signIdToken({
          sub: 'user-sub-1',
          iss: CHATGPT_ISSUER,
          aud: form.client_id,
          exp: Math.floor(Date.now() / 1000) + 3600,
          nonce,
          email: 'user@example.com',
        });
        return jsonResponse({
          access_token: 'access-token-1',
          refresh_token: 'refresh-token-1',
          id_token,
          token_type: 'Bearer',
          expires_in: 3600,
          scope: CHATGPT_DIRECT_SCOPE,
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;

    let callbackPromise: Promise<Response> | undefined;
    const started = await startChatgptDirectAuth({
      fetchImpl,
      openBrowser: (url) => {
        authorizeUrl = url;
        const parsed = new URL(url);
        nonce = parsed.searchParams.get('nonce') ?? '';
        const callback = new URL(parsed.searchParams.get('redirect_uri')!);
        callback.searchParams.set('code', 'auth-code-1');
        callback.searchParams.set('state', parsed.searchParams.get('state')!);
        callback.searchParams.set('client_id', 'oaiapp_issued_1');
        callback.searchParams.set('scope', CHATGPT_DIRECT_SCOPE);
        callbackPromise = fetch(callback.toString());
        return true;
      },
    });
    const callbackResponse = await callbackPromise!;
    expect(callbackResponse.status).toBe(200);

    const poll = await waitForPoll(started.loginId);
    expect(poll.status).toBe('complete');

    const parsedAuthorize = new URL(authorizeUrl);
    const challenge = parsedAuthorize.searchParams.get('code_challenge')!;
    expect(parsedAuthorize.searchParams.get('client_id')).toBe('dynamic_agent_client');
    expect(parsedAuthorize.searchParams.get('agent_name_hint')).toBe('Koryphaios');
    expect(seenTokenForms).toHaveLength(1);
    const form = seenTokenForms[0]!;
    expect(form.grant_type).toBe('authorization_code');
    expect(form.client_id).toBe('oaiapp_issued_1');
    expect(form.code).toBe('auth-code-1');
    expect(form.resource).toBe(CHATGPT_DIRECT_RESOURCE);
    expect(form.redirect_uri).toBe(parsedAuthorize.searchParams.get('redirect_uri'));
    expect(base64url(createHash('sha256').update(form.code_verifier!).digest())).toBe(challenge);

    const record = getActiveChatgptDirectRecord();
    expect(record).not.toBeNull();
    expect(record!.client_id).toBe('oaiapp_issued_1');
    expect(record!.subject).toBe('user-sub-1');
    expect(record!.email).toBe('user@example.com');
    expect(record!.access_token).toBe('access-token-1');
    expect(record!.refresh_token).toBe('refresh-token-1');
    expect(record!.scopes).toContain(CHATGPT_DIRECT_PLAN_SCOPE);
    expect(hasChatgptDirectPlanUsage(record!)).toBe(true);
    expect(record!.ext_agent_host_id.startsWith('urn:uuid:')).toBe(true);

    const credentialsPath = join(chatgptDirectHomeDir(), 'credentials.json');
    expect(existsSync(credentialsPath)).toBe(true);
    expect(statSync(credentialsPath).mode & 0o777).toBe(0o600);
    const raw = readFileSync(credentialsPath, 'utf8');
    expect(raw).toContain('oaiapp_issued_1');
    releaseChatgptDirectLogin(started.loginId);
  });

  it('reuses the issued client id, id token hint and email for a returning sign-in', async () => {
    writeDirectRecord();
    let authorizeUrl = '';
    let nonce = '';
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === CHATGPT_OPENID_CONFIG_URL) {
        return jsonResponse({ jwks_uri: 'https://auth.openai.com/.well-known/jwks.json' });
      }
      if (url === 'https://auth.openai.com/.well-known/jwks.json') {
        return jsonResponse({ keys: [publicJwk] });
      }
      if (url === CHATGPT_TOKEN_URL) {
        const form = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')));
        return jsonResponse({
          access_token: 'access-token-2',
          refresh_token: 'refresh-token-2',
          id_token: signIdToken({
            sub: 'user-sub-1',
            iss: CHATGPT_ISSUER,
            aud: form.client_id,
            exp: Math.floor(Date.now() / 1000) + 3600,
            nonce,
            email: 'user@example.com',
          }),
          token_type: 'Bearer',
          expires_in: 3600,
          scope: CHATGPT_DIRECT_SCOPE,
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;
    let callbackPromise: Promise<Response> | undefined;
    const started = await startChatgptDirectAuth({
      fetchImpl,
      openBrowser: (url) => {
        authorizeUrl = url;
        const parsed = new URL(url);
        nonce = parsed.searchParams.get('nonce') ?? '';
        const callback = new URL(parsed.searchParams.get('redirect_uri')!);
        callback.searchParams.set('code', 'auth-code-2');
        callback.searchParams.set('state', parsed.searchParams.get('state')!);
        // Reauthorization callbacks may omit client_id; the saved one is used.
        callbackPromise = fetch(callback.toString());
        return true;
      },
    });
    const parsed = new URL(authorizeUrl);
    expect(parsed.searchParams.get('client_id')).toBe('oaiapp_saved_1');
    expect(parsed.searchParams.get('id_token_hint')).toBe('id-token');
    expect(parsed.searchParams.get('login_hint')).toBe('user@example.com');
    expect(parsed.searchParams.get('agent_name_hint')).toBeNull();

    expect((await callbackPromise!).status).toBe(200);
    const poll = await waitForPoll(started.loginId);
    expect(poll.status).toBe('complete');
    expect(getActiveChatgptDirectRecord()?.access_token).toBe('access-token-2');
    releaseChatgptDirectLogin(started.loginId);
  });

  it('reports declined consent clearly and stores nothing', async () => {
    let callbackPromise: Promise<Response> | undefined;
    const started = await startChatgptDirectAuth({
      fetchImpl: fetch,
      openBrowser: (url) => {
        const parsed = new URL(url);
        const callback = new URL(parsed.searchParams.get('redirect_uri')!);
        callback.searchParams.set('error', 'access_denied');
        callback.searchParams.set('state', parsed.searchParams.get('state')!);
        callbackPromise = fetch(callback.toString());
        return true;
      },
    });
    expect((await callbackPromise!).status).toBe(400);
    const poll = await waitForPoll(started.loginId);
    expect(poll.status).toBe('error');
    if (poll.status === 'error') {
      expect(poll.error).toContain('consent was declined');
      expect(poll.error).toContain('did not switch to another billing path');
    }
    expect(getActiveChatgptDirectRecord()).toBeNull();
    releaseChatgptDirectLogin(started.loginId);
  });

  it('keeps a sign-in without the plan scope but does not enable plan usage', async () => {
    let nonce = '';
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === CHATGPT_OPENID_CONFIG_URL) {
        return jsonResponse({ jwks_uri: 'https://auth.openai.com/.well-known/jwks.json' });
      }
      if (url === 'https://auth.openai.com/.well-known/jwks.json') {
        return jsonResponse({ keys: [publicJwk] });
      }
      if (url === CHATGPT_TOKEN_URL) {
        const form = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')));
        return jsonResponse({
          access_token: 'access-token-3',
          refresh_token: 'refresh-token-3',
          id_token: signIdToken({
            sub: 'user-sub-3',
            iss: CHATGPT_ISSUER,
            aud: form.client_id,
            exp: Math.floor(Date.now() / 1000) + 3600,
            nonce,
          }),
          token_type: 'Bearer',
          expires_in: 3600,
          scope: 'openid profile email offline_access',
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;
    let callbackPromise: Promise<Response> | undefined;
    const started = await startChatgptDirectAuth({
      fetchImpl,
      openBrowser: (url) => {
        const parsed = new URL(url);
        nonce = parsed.searchParams.get('nonce') ?? '';
        const callback = new URL(parsed.searchParams.get('redirect_uri')!);
        callback.searchParams.set('code', 'auth-code-3');
        callback.searchParams.set('state', parsed.searchParams.get('state')!);
        callback.searchParams.set('client_id', 'oaiapp_issued_3');
        callbackPromise = fetch(callback.toString());
        return true;
      },
    });
    await callbackPromise!;
    const poll = await waitForPoll(started.loginId);
    expect(poll.status).toBe('complete');
    if (poll.status === 'complete') {
      expect(hasChatgptDirectPlanUsage(poll.record)).toBe(false);
    }
    releaseChatgptDirectLogin(started.loginId);
  });
});

// ─── Token refresh ──────────────────────────────────────────────────────────

describe('direct ChatGPT token refresh', () => {
  it('refreshes near expiry, rotates the refresh token and saves both together', async () => {
    writeDirectRecord({ expires_at: Date.now() + 1_000 });
    const forms: Array<Record<string, string>> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url !== CHATGPT_TOKEN_URL) throw new Error(`unexpected fetch ${url}`);
      const form = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')));
      forms.push(form);
      return jsonResponse({
        access_token: 'access-token-rotated',
        refresh_token: 'refresh-token-rotated',
        token_type: 'Bearer',
        expires_in: 3600,
        scope: CHATGPT_DIRECT_SCOPE,
      });
    }) as typeof fetch;

    const { accessToken } = await getChatgptDirectAccessToken({ fetchImpl });
    expect(accessToken).toBe('access-token-rotated');
    expect(forms[0]).toEqual({
      grant_type: 'refresh_token',
      client_id: 'oaiapp_saved_1',
      refresh_token: 'refresh-token-1',
      resource: CHATGPT_DIRECT_RESOURCE,
    });
    const saved = getActiveChatgptDirectRecord()!;
    expect(saved.access_token).toBe('access-token-rotated');
    expect(saved.refresh_token).toBe('refresh-token-rotated');
    expect(saved.scopes).toContain(CHATGPT_DIRECT_PLAN_SCOPE);
  });

  it('clears unusable tokens on invalid_grant and asks for a new sign-in', async () => {
    writeDirectRecord({ expires_at: Date.now() + 1_000 });
    const fetchImpl = (async () =>
      jsonResponse({ error: 'invalid_grant', error_description: 'refresh token reused' }, 400)) as typeof fetch;
    await expect(refreshChatgptDirectCredentials({ fetchImpl })).rejects.toThrow(
      'expired or was revoked',
    );
    const saved = getActiveChatgptDirectRecord()!;
    expect(saved.refresh_token).toBe('');
    expect(saved.access_token).toBe('');
    expect(saved.client_id).toBe('oaiapp_saved_1');
  });

  it('keeps credentials on a transient refresh failure', async () => {
    writeDirectRecord({ expires_at: Date.now() + 1_000 });
    const fetchImpl = (async () => jsonResponse({ error: 'server_error' }, 503)) as typeof fetch;
    await expect(refreshChatgptDirectCredentials({ fetchImpl })).rejects.toBeInstanceOf(
      ChatgptDirectAuthError,
    );
    const saved = getActiveChatgptDirectRecord()!;
    expect(saved.refresh_token).toBe('refresh-token-1');
    expect(saved.access_token).toBe('access-token-1');
  });

  it('refuses inference when plan usage scope was not granted', async () => {
    writeDirectRecord({ scopes: ['openid', 'profile'] });
    await expect(getChatgptDirectAccessToken({ fetchImpl: fetch })).rejects.toThrow(
      'ChatGPT plan usage is not enabled',
    );
  });
});

// ─── Models + error mapping ─────────────────────────────────────────────────

describe('direct ChatGPT models and errors', () => {
  it('keeps only visibility=list rows in server order with display names', async () => {
    expect(
      filterChatgptDirectModels([
        { slug: 'a', visibility: 'list', display_name: 'A' },
        { slug: 'hidden', visibility: 'hidden' },
        { slug: 'b', visibility: 'list' },
        { visibility: 'list' },
      ]),
    ).toEqual([
      { slug: 'a', visibility: 'list', display_name: 'A' },
      { slug: 'b', visibility: 'list' },
    ]);
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      expect(url).toBe('https://api.openai.com/v1/models');
      const headers = new Headers(init?.headers);
      expect(headers.get('Authorization')).toBe('Bearer access-token-1');
      return jsonResponse({
        models: [
          { slug: 'gpt-6.1-sol', display_name: 'GPT-6.1 Sol', visibility: 'list' },
          { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', visibility: 'list' },
          { slug: 'internal', display_name: 'Internal', visibility: 'hide' },
        ],
      });
    }) as typeof fetch;
    const rows = await fetchChatgptDirectModels('access-token-1', { fetchImpl });
    expect(rows.map((row) => row.slug)).toEqual(['gpt-6.1-sol', 'gpt-6.2-sol']);
    expect(chatgptDirectModelDefinition(rows[0]!)).toMatchObject({
      id: 'gpt-6.1-sol',
      apiModelId: 'gpt-6.1-sol',
      name: 'GPT-6.1 Sol',
      provider: 'codex-auth',
    });
  });

  it('maps usage limits, eligibility, unavailable, auth and declined-consent errors clearly', () => {
    const limit = describeChatgptDirectFailure({
      code: 'subscription_sharing_usage_limit_exceeded',
      status: 429,
      requestId: 'req_1',
    });
    expect(limit.transient).toBe(false);
    expect(limit.message).toContain(CHATGPT_USAGE_SETTINGS_URL);
    expect(limit.message).toContain('did not switch to another billing path');
    expect(limit.message).toContain('req_1');

    expect(
      describeChatgptDirectFailure({ code: 'subscription_sharing_user_not_eligible', status: 403 })
        .transient,
    ).toBe(false);
    expect(
      describeChatgptDirectFailure({ code: 'subscription_sharing_usage_unavailable', status: 503 })
        .transient,
    ).toBe(true);
    expect(
      describeChatgptDirectFailure({ code: 'subscription_sharing_unsupported_capability', param: 'tool' })
        .message,
    ).toContain('tool');
    expect(
      describeChatgptDirectFailure({
        code: 'chatpass_v2_scope_not_authorized',
        status: 403,
      }).message,
    ).toContain('does not authorize ChatGPT plan requests');

    expect(describeChatgptDirectFailure({ status: 401 }).message).toContain('Sign in again');
    expect(describeChatgptDirectFailure({ status: 403, detail: 'region blocked' }).message).toContain(
      'region blocked',
    );
    const unavailable = describeChatgptDirectFailure({ status: 503 });
    expect(unavailable.transient).toBe(true);
    expect(unavailable.message).toContain('kept your sign-in');
  });
});

// ─── Responses request builder ──────────────────────────────────────────────

describe('Responses API request building', () => {
  it('groups Kory tools in one namespace and omits unsupported preview fields', () => {
    const { body, wireToOriginal } = buildChatgptResponsesRequest(
      makeStreamRequest({ reasoningLevel: 'high', temperature: 0.4, maxTokens: 123 }),
    );
    expect(body.model).toBe('gpt-6.1-sol');
    expect(body.store).toBe(false);
    expect(body.stream).toBe(true);
    expect(body.instructions).toBe('You are Kory.');
    expect((body.tools as Array<Record<string, unknown>>)).toHaveLength(1);
    const namespace = (body.tools as Array<Record<string, unknown>>)[0]!;
    expect(namespace.type).toBe('namespace');
    expect(namespace.name).toBe(KORY_TOOL_NAMESPACE);
    const fns = namespace.tools as Array<Record<string, unknown>>;
    expect(fns.map((fn) => fn.name)).toEqual(['rename_session', 'read_file']);
    expect(fns[0]).toMatchObject({ type: 'function', name: 'rename_session' });
    expect(wireToOriginal.get('read_file')).toBe('kory__read_file');
    expect(body.reasoning).toEqual({ effort: 'high', summary: 'auto' });

    for (const forbidden of [
      'temperature',
      'max_output_tokens',
      'max_tokens',
      'top_p',
      'truncation',
      'previous_response_id',
      'conversation',
      'background',
      'metadata',
      'user',
      'safety_identifier',
      'prompt_cache_retention',
      'top_logprobs',
      'moderation',
      'multi_agent',
      'prompt',
    ]) {
      expect(body[forbidden]).toBeUndefined();
    }
  });

  it('sends full history with function calls, tool outputs, images and developer messages', () => {
    const { body } = buildChatgptResponsesRequest({
      systemPrompt: '',
      model: 'gpt-6.1-sol',
      messages: [
        { role: 'system', content: 'HOST CONTINUE: keep going.' },
        { role: 'user', content: 'Rename this chat.' },
        {
          role: 'assistant',
          content: 'Renaming.',
          tool_calls: [
            { id: 'call_1', name: 'rename_session', input: { title: 'New title' } },
            { id: 'call_2', name: 'kory__read_file', input: { path: 'a.txt' } },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', content: '{"ok":true}' },
        { role: 'tool', tool_call_id: 'call_2', content: [{ type: 'tool_result', toolCallId: 'call_2', toolOutput: 'file text' }] },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'See image.' },
            { type: 'image', imageData: 'QUJD', imageMimeType: 'image/png' },
          ],
        },
      ],
    });
    const input = body.input as Array<Record<string, unknown>>;
    expect(input[0]).toEqual({
      type: 'message',
      role: 'developer',
      content: [{ type: 'input_text', text: 'HOST CONTINUE: keep going.' }],
    });
    expect(input.some((item) => item.role === 'system')).toBe(false);
    expect(input).toContainEqual({
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'Rename this chat.' }],
    });
    expect(input).toContainEqual({
      type: 'message',
      role: 'assistant',
      content: [{ type: 'output_text', text: 'Renaming.' }],
    });
    expect(input).toContainEqual({
      type: 'function_call',
      call_id: 'call_1',
      namespace: KORY_TOOL_NAMESPACE,
      name: 'rename_session',
      arguments: JSON.stringify({ title: 'New title' }),
    });
    expect(input).toContainEqual({
      type: 'function_call',
      call_id: 'call_2',
      namespace: KORY_TOOL_NAMESPACE,
      name: 'read_file',
      arguments: JSON.stringify({ path: 'a.txt' }),
    });
    expect(input).toContainEqual({ type: 'function_call_output', call_id: 'call_1', output: '{"ok":true}' });
    expect(input).toContainEqual({ type: 'function_call_output', call_id: 'call_2', output: 'file text' });
    expect(input).toContainEqual({
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: 'See image.' },
        { type: 'input_image', image_url: 'data:image/png;base64,QUJD' },
      ],
    });
  });

  it('maps namespaced function call names back to Kory tool names', () => {
    const allowed = new Set(['rename_session', 'kory__read_file']);
    const wire = new Map([
      ['rename_session', 'rename_session'],
      ['read_file', 'kory__read_file'],
    ]);
    expect(resolveResponsesToolCallName('kory', 'rename_session', wire, allowed)).toBe('rename_session');
    expect(resolveResponsesToolCallName('kory', 'read_file', wire, allowed)).toBe('kory__read_file');
    expect(resolveResponsesToolCallName(undefined, 'kory__read_file', wire, allowed)).toBe('kory__read_file');
  });
});

// ─── Responses streaming ────────────────────────────────────────────────────

describe('Responses streaming transport', () => {
  it('preserves a completed-only summary without inferring a reasoning duration', async () => {
    const item = { id: 'rs-buffered', type: 'reasoning', summary: [{ text: 'The final summary.' }] };
    const fetchImpl = (async () => sseResponse([
      { type: 'response.output_item.done', item },
      { type: 'response.output_text.delta', delta: 'Answer.' },
      { type: 'response.completed', response: { output: [item] } },
    ])) as typeof fetch;
    const events = await collect(streamChatgptDirectResponses(makeStreamRequest(), {
      accessToken: 'fixture', fetchImpl,
    }));
    expect(events.filter(({ type }) => type.startsWith('thinking'))).toEqual([
      { type: 'thinking_delta', thinking: 'The final summary.', reasoningKind: 'summary', timeUnknown: true },
      { type: 'thinking_stop', timeUnknown: true },
    ]);
  });
  it('streams text, maps a namespaced function call and reports usage at completion', async () => {
    let capturedBody: Record<string, unknown> | null = null;
    let capturedAuth = '';
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      expect(url).toBe('https://api.openai.com/v1/responses');
      capturedAuth = new Headers(init?.headers).get('Authorization') ?? '';
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return sseResponse([
        { type: 'response.created', response: { id: 'resp_1' } },
        { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_1' } },
        { type: 'response.reasoning_summary_text.delta', item_id: 'rs_1', summary_index: 0, delta: 'Thinking…' },
        { type: 'response.output_item.done', item: { type: 'reasoning', id: 'rs_1', summary: [{ text: 'Thinking…' }] } },
        { type: 'response.output_item.added', output_index: 1, item: { type: 'message', id: 'msg_1' } },
        { type: 'response.output_text.delta', delta: 'Hel' },
        { type: 'response.output_text.delta', delta: 'lo!' },
        {
          type: 'response.output_item.added',
          output_index: 2,
          item: {
            type: 'function_call',
            id: 'fc_1',
            call_id: 'call_1',
            namespace: 'kory',
            name: 'rename_session',
            arguments: '',
          },
        },
        { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"title":' },
        { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '"Hi"}' },
        { type: 'response.function_call_arguments.done', item_id: 'fc_1', arguments: '{"title":"Hi"}' },
        {
          type: 'response.output_item.done',
          output_index: 2,
          item: {
            type: 'function_call',
            id: 'fc_1',
            call_id: 'call_1',
            namespace: 'kory',
            name: 'rename_session',
            arguments: '{"title":"Hi"}',
          },
        },
        {
          type: 'response.completed',
          response: {
            id: 'resp_1',
            status: 'completed',
            usage: {
              input_tokens: 120,
              output_tokens: 30,
              input_tokens_details: { cached_tokens: 10 },
              output_tokens_details: { reasoning_tokens: 5 },
            },
          },
        },
      ]);
    }) as typeof fetch;

    const events = await collect(
      streamChatgptDirectResponses(makeStreamRequest(), {
        accessToken: 'access-token-1',
        fetchImpl,
      }),
    );
    expect(capturedAuth).toBe('Bearer access-token-1');
    expect(capturedBody!.store).toBe(false);
    expect(capturedBody!.stream).toBe(true);
    expect(capturedBody!.instructions).toBe('You are Kory.');
    const namespace = (capturedBody!.tools as Array<Record<string, unknown>>)[0]!;
    expect(namespace.type).toBe('namespace');
    expect(namespace.name).toBe('kory');

    const text = events
      .filter((event) => event.type === 'content_delta')
      .map((event) => event.content)
      .join('');
    expect(text).toBe('Hello!');
    expect(events.filter((event) => event.type === 'thinking_delta')).toEqual([
      { type: 'thinking_delta', started: true },
      { type: 'thinking_delta', thinking: 'Thinking…', reasoningKind: 'summary' },
    ]);
    expect(events.findIndex(({ type }) => type === 'thinking_stop')).toBeLessThan(
      events.findIndex(({ type }) => type === 'content_delta'),
    );

    const start = events.find((event) => event.type === 'tool_use_start')!;
    expect(start).toMatchObject({ toolCallId: 'call_1', toolName: 'rename_session' });
    const deltaArgs = events
      .filter((event) => event.type === 'tool_use_delta')
      .map((event) => event.toolInput)
      .join('');
    expect(deltaArgs).toBe('{"title":"Hi"}');
    const stop = events.find((event) => event.type === 'tool_use_stop')!;
    expect(stop).toMatchObject({ toolCallId: 'call_1', toolInput: '{"title":"Hi"}' });

    const usage = events.find((event) => event.type === 'usage_update')!;
    expect(usage).toMatchObject({ tokensIn: 120, tokensOut: 30, tokensCacheRead: 10 });
    const complete = events.find((event) => event.type === 'complete')!;
    expect(complete.finishReason).toBe('tool_use');
    expect(events.some((event) => event.type === 'error')).toBe(false);
  });

  it('returns a clear usage-limit error before a stream opens', async () => {
    const fetchImpl = (async () =>
      jsonResponse(
        {
          error: {
            code: 'subscription_sharing_usage_limit_exceeded',
            message: 'limit',
          },
        },
        429,
        { 'x-request-id': 'req_limit' },
      )) as typeof fetch;
    const events = await collect(
      streamChatgptDirectResponses(makeStreamRequest(), { accessToken: 'a', fetchImpl }),
    );
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe('error');
    expect(events[0]!.errorTransient).toBe(false);
    expect(events[0]!.error).toContain(CHATGPT_USAGE_SETTINGS_URL);
    expect(events[0]!.error).toContain('req_limit');
  });

  it('surfaces a response.failed usage-limit error after streaming has begun', async () => {
    const fetchImpl = (async () =>
      sseResponse([
        { type: 'response.output_text.delta', delta: 'partial' },
        {
          type: 'response.failed',
          response: {
            error: {
              code: 'subscription_sharing_usage_limit_exceeded',
              message: 'plan limit reached',
            },
          },
        },
      ])) as typeof fetch;
    const events = await collect(
      streamChatgptDirectResponses(makeStreamRequest(), { accessToken: 'a', fetchImpl }),
    );
    expect(events[0]).toMatchObject({ type: 'content_delta', content: 'partial' });
    const error = events.find((event) => event.type === 'error')!;
    expect(error.errorTransient).toBe(false);
    expect(error.error).toContain(CHATGPT_USAGE_SETTINGS_URL);
    expect(events.some((event) => event.type === 'complete')).toBe(false);
  });

  it('treats a stream without response.completed as a transient failure', async () => {
    const fetchImpl = (async () =>
      sseResponse([{ type: 'response.output_text.delta', delta: 'half' }])) as typeof fetch;
    const events = await collect(
      streamChatgptDirectResponses(makeStreamRequest(), { accessToken: 'a', fetchImpl }),
    );
    const error = events.find((event) => event.type === 'error')!;
    expect(error.error).toContain('ended before response.completed');
    expect(error.errorTransient).toBe(true);
    expect(events.some((event) => event.type === 'complete')).toBe(false);
  });

  it('refreshes the access token once after a pre-stream 401 and retries', async () => {
    let calls = 0;
    const auths: string[] = [];
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      calls += 1;
      auths.push(new Headers(init?.headers).get('Authorization') ?? '');
      if (calls === 1) return jsonResponse({ detail: 'token expired' }, 401);
      return sseResponse([
        { type: 'response.output_text.delta', delta: 'ok' },
        {
          type: 'response.completed',
          response: { status: 'completed', usage: { input_tokens: 5, output_tokens: 1 } },
        },
      ]);
    }) as typeof fetch;
    let refreshed = 0;
    const events = await collect(
      streamChatgptDirectResponses(makeStreamRequest(), {
        accessToken: 'old-token',
        fetchImpl,
        refreshAccessToken: async () => {
          refreshed += 1;
          return 'new-token';
        },
      }),
    );
    expect(refreshed).toBe(1);
    expect(auths).toEqual(['Bearer old-token', 'Bearer new-token']);
    expect(events.some((event) => event.type === 'complete')).toBe(true);
  });

  it('reports 503 as a transient direct-admission error with a safe detail message', async () => {
    const fetchImpl = (async () => jsonResponse({ detail: 'routing temporarily off' }, 503)) as typeof fetch;
    const events = await collect(
      streamChatgptDirectResponses(makeStreamRequest(), { accessToken: 'a', fetchImpl }),
    );
    expect(events[0]).toMatchObject({ type: 'error', errorTransient: true });
    expect(events[0]!.error).toContain('temporarily unavailable');
    expect(events[0]!.error).toContain('kept your sign-in');
  });
});

// ─── Codex Auth direct mode ─────────────────────────────────────────────────

describe('Codex Auth direct mode', () => {
  it('populates the picker from /v1/models and streams without codex', async () => {
    writeDirectRecord();
    const provider = new CodexAuthProvider(directProviderConfig());
    const originalFetch = globalThis.fetch;
    const calls: Array<{ url: string; body?: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://api.openai.com/v1/models' && (init?.method ?? 'GET') === 'GET') {
        calls.push({ url });
        return jsonResponse({
          models: [
            { slug: 'gpt-6.1-sol', display_name: 'GPT-6.1 Sol', visibility: 'list' },
            { slug: 'hidden-model', display_name: 'Hidden', visibility: 'hidden' },
          ],
        });
      }
      if (url === 'https://api.openai.com/v1/responses' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        calls.push({ url, body });
        return sseResponse([
          { type: 'response.output_text.delta', delta: 'Hello from the direct route.' },
          {
            type: 'response.completed',
            response: { status: 'completed', usage: { input_tokens: 42, output_tokens: 9 } },
          },
        ]);
      }
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;
    try {
      await provider.refreshModels();
      expect(provider.getModelDiscoveryError()).toBeUndefined();
      expect(provider.isAvailable()).toBe(true);
      expect(provider.listModels().map((model) => model.id)).toEqual(['gpt-6.1-sol']);
      expect(provider.listModels()[0]!.name).toBe('GPT-6.1 Sol');

      const events = await collect(provider.streamResponse(makeStreamRequest({ model: 'gpt-6.1-sol' })));
      expect(events.filter((event) => event.type === 'content_delta').map((e) => e.content).join('')).toBe(
        'Hello from the direct route.',
      );
      expect(events.some((event) => event.type === 'complete')).toBe(true);
      const responsesCall = calls.find((call) => call.url.endsWith('/responses'))!;
      expect(responsesCall.body!.store).toBe(false);
      expect(responsesCall.body!.stream).toBe(true);
      expect(responsesCall.body!.model).toBe('gpt-6.1-sol');
      expect((responsesCall.body!.tools as Array<Record<string, unknown>>)[0]!.type).toBe('namespace');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('fails clearly when not signed in and never falls back to Codex', async () => {
    const provider = new CodexAuthProvider(directProviderConfig());
    expect(provider.isAvailable()).toBe(false);
    expect(provider.listModels()).toEqual([]);
    const events = await collect(provider.streamResponse(makeStreamRequest()));
    expect(events).toHaveLength(1);
    expect(events[0]!.type).toBe('error');
    expect(events[0]!.error).toContain('Not signed in with a ChatGPT plan connection');
    expect(events[0]!.errorTransient).toBe(false);
  });

  it('reports model discovery errors in direct mode without throwing', async () => {
    writeDirectRecord();
    const provider = new CodexAuthProvider(directProviderConfig());
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      jsonResponse(
        { error: { code: 'subscription_sharing_user_not_eligible', message: 'not eligible' } },
        403,
      )) as typeof fetch;
    try {
      await provider.refreshModels();
      expect(provider.listModels()).toEqual([]);
      expect(provider.getModelDiscoveryError()).toContain('not available');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('ignores a stale managed marker when no direct credentials exist', async () => {
    // An old app-server marker is not a connection: no direct record means not
    // available, and no direct credential is invented for it.
    const provider = new CodexAuthProvider({
      name: 'codex-auth',
      authToken: 'codex-managed-chatgpt',
      disabled: false,
    } as ProviderConfig);
    expect(provider.isAvailable()).toBe(false);
    expect(getActiveChatgptDirectRecord()).toBeNull();
  });
});
