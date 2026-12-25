import { afterEach, expect, test } from 'bun:test';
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
