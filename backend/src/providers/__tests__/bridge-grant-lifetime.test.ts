import { afterEach, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { buildKoryCliMcpConfig } from '../kory-cli-mcp-config';
import {
  auxiliaryBridgeSessionParent,
  clearKoryBridgeGrantsForTesting,
  createKoryBridgeGrantLease,
  getKoryBridgeGrant,
  readBridgeGrantScopeFromFile,
  revokeKoryBridgeGrantsForSession,
  signedBridgeHeadersFromFile,
  verifySignedBridgeRequest,
} from '../bridge-grant';

const SESSION = 'grant-lifetime-test';
const ENDPOINT = '/api/v1/mcp-bridge/execute';
const BODY = { sessionId: SESSION, role: 'worker' };
const SHORT_LIFETIME_MS = 10 * 60 * 1000;

afterEach(() => {
  revokeKoryBridgeGrantsForSession(SESSION);
  revokeKoryBridgeGrantsForSession('grant-lifetime-other');
  clearKoryBridgeGrantsForTesting();
});

function authorize(authFile: string, now: number) {
  const headers = signedBridgeHeadersFromFile(authFile, 'mcp', 'POST', ENDPOINT, BODY, {
    timestamp: now,
  });
  return verifySignedBridgeRequest(new Headers(headers), 'mcp', 'POST', ENDPOINT, BODY, now);
}

test('a lease-owned grant survives the short window so a long turn keeps its tools', () => {
  const lease = createKoryBridgeGrantLease(SESSION, 'worker');
  const handle = lease.grant(['mcp:execute']);
  const scope = readBridgeGrantScopeFromFile(handle.path);

  // The lease (child close) is authoritative; the file expiry is a crash
  // backstop, so it must sit well past the ten-minute window.
  expect(scope.expiresAt - Date.now()).toBeGreaterThan(SHORT_LIFETIME_MS * 5);

  // Eleven minutes into the turn: the old wall-clock prune both dropped the
  // record and deleted the file, and every later hook was refused with
  // "Kory permission authorization is unavailable".
  const later = Date.now() + SHORT_LIFETIME_MS + 60_000;
  expect(authorize(handle.path, later)?.sessionId).toBe(SESSION);
  expect(readBridgeGrantScopeFromFile(handle.path).expiresAt - Date.now()).toBeGreaterThan(
    SHORT_LIFETIME_MS,
  );

  lease.cleanup();
});

test('a grant minted outside a lease still expires on the short window', () => {
  const handle = getKoryBridgeGrant('grant-lifetime-other', 'worker', ['mcp:execute']);
  const body = { sessionId: 'grant-lifetime-other', role: 'worker' };
  const later = Date.now() + SHORT_LIFETIME_MS + 60_000;
  const headers = signedBridgeHeadersFromFile(handle.path, 'mcp', 'POST', ENDPOINT, body, {
    timestamp: later,
  });

  expect(readBridgeGrantScopeFromFile(handle.path).expiresAt - Date.now()).toBeLessThanOrEqual(
    SHORT_LIFETIME_MS,
  );
  expect(
    verifySignedBridgeRequest(new Headers(headers), 'mcp', 'POST', ENDPOINT, body, later),
  ).toBeNull();
});

test('auxiliary session ids resolve to their parent chat', () => {
  expect(auxiliaryBridgeSessionParent(`${SESSION}:compaction:cmp-123`)).toBe(SESSION);
  expect(auxiliaryBridgeSessionParent(`${SESSION}:tool-summary`)).toBe(SESSION);
  expect(auxiliaryBridgeSessionParent(`${SESSION}:web-search:freebuff`)).toBe(SESSION);
  expect(auxiliaryBridgeSessionParent(SESSION)).toBeNull();
  expect(auxiliaryBridgeSessionParent('worker-session-abc')).toBeNull();
});

test('the sandbox exposes the actual configured MCP grant through the whole turn', () => {
  const lease = createKoryBridgeGrantLease(SESSION, 'worker');
  const other = createKoryBridgeGrantLease(SESSION, 'worker');
  try {
    const mounted = lease.grant(['mcp:catalog', 'mcp:execute']);
    const [config] = buildKoryCliMcpConfig(
      {
        provider: 'cursor',
        role: 'worker',
        sessionId: SESSION,
        tools: [],
        workingDirectory: '.',
        sandbox: undefined,
        systemPrompt: '',
        bridgeGrantLease: lease,
      },
      'cursor',
    )!;
    const configured = config!.env!.KORY_BRIDGE_AUTH_FILE!;
    expect(dirname(configured)).toBe(mounted.directory);
    expect(configured).toBe(mounted.path);
    expect(lease.grant(['mcp:execute', 'mcp:catalog', 'mcp:execute']).path).toBe(configured);
    expect(lease.grant(['mcp:catalog']).path).not.toBe(configured);
    const hook = lease.grant(['hook:pre-tool']);
    expect(hook.path).not.toBe(configured);
    expect(lease.grantDirectories()).toHaveLength(3);
    expect(lease.grantDirectories()).toContain(mounted.directory);
    expect(lease.grantDirectories()).toContain(hook.directory);
    const second = other.grant(['mcp:catalog', 'mcp:execute']);
    expect(second.path).not.toBe(configured);
    const firstCall = authorize(configured, Date.now());
    expect(firstCall?.sessionId).toBe(SESSION);
    expect(authorize(configured, Date.now())?.grantId).toBe(firstCall!.grantId);
    lease.cleanup();
    expect(existsSync(configured)).toBe(false);
    expect(lease.grantDirectories()).toEqual([]);
    expect(firstCall?.signal.aborted).toBe(true);
    expect(authorize(second.path, Date.now())?.sessionId).toBe(SESSION);
  } finally {
    lease.cleanup();
    other.cleanup();
  }
});

test('a revoked turn cannot reissue the mount for a later call', () => {
  const lease = createKoryBridgeGrantLease(SESSION, 'worker');
  lease.grant(['mcp:catalog', 'mcp:execute']);
  revokeKoryBridgeGrantsForSession(SESSION);
  expect(() => lease.grant(['mcp:catalog', 'mcp:execute'])).toThrow();
  expect(() => lease.grant(['mcp:catalog'])).toThrow();
  lease.cleanup();
});
