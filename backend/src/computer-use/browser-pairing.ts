import { randomBytes, randomUUID } from 'node:crypto';
import { PERSONAL_BROWSER_APP_ID } from '@koryphaios/shared';
import { requestPeer } from '../auth/request-peer';

const MAX_PAIRINGS = 64;
const codes = new Map<string, { sessionId: string; expiresAt: number }>();
const connections = new Map<
  string,
  {
    appId: string;
    sessionId: string;
    windowId: string;
    instanceId: string;
    origin: string;
    extension: string;
    expiresAt: number;
  }
>();

export function createBrowserPairing(sessionId: string): string {
  const now = Date.now();
  for (const [code, pairing] of codes) {
    if (pairing.expiresAt <= now) codes.delete(code);
  }
  if (codes.size >= MAX_PAIRINGS) throw new Error('Too many unclaimed browser pairing links');
  const code = randomBytes(24).toString('base64url');
  codes.set(code, { sessionId, expiresAt: now + 120_000 });
  return code;
}

function extensionOrigin(request: Request): string | undefined {
  const peer = requestPeer(request);
  if (!peer || !(peer.startsWith('127.') || peer === '::1' || peer.startsWith('::ffff:127.')))
    return undefined;
  const origin = request.headers.get('origin');
  return origin && /^chrome-extension:\/\/[a-p]{32}$/.test(origin) ? origin : undefined;
}

export function connectBrowserTab(request: Request, code: string, origin: string) {
  const extension = extensionOrigin(request);
  const url = URL.parse(origin);
  if (!extension || !url || url.origin !== origin || !['http:', 'https:'].includes(url.protocol))
    return undefined;
  // Personal browser access never targets local Koryphaios control surfaces.
  const host = url.hostname.replace(/\.$/, '');
  if (
    host.startsWith('127.') ||
    host === '[::1]' ||
    host === '[::]' ||
    host === '0.0.0.0' ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    origin === new URL(request.url).origin
  )
    return undefined;
  const now = Date.now();
  for (const [token, connection] of connections) {
    if (connection.expiresAt <= now) connections.delete(token);
  }
  const pairing = codes.get(code);
  if (!pairing || pairing.expiresAt <= now || connections.size >= MAX_PAIRINGS) return undefined;
  codes.delete(code);
  const token = randomBytes(32).toString('base64url');
  const identity = {
    appId: PERSONAL_BROWSER_APP_ID,
    sessionId: pairing.sessionId,
    windowId: randomUUID(),
    instanceId: randomUUID(),
  };
  connections.set(token, { ...identity, origin, extension, expiresAt: now + 8 * 60 * 60 * 1000 });
  return { token, ...identity };
}

export function pairedBrowserTab(
  request: Request,
  identity: { sessionId: string; windowId: string; instanceId: string; origin?: string },
) {
  const extension = extensionOrigin(request);
  const auth = request.headers.get('authorization') ?? '';
  const token = auth.startsWith('Browser ') ? auth.slice('Browser '.length) : '';
  const tab = connections.get(token);
  if (
    !extension ||
    !tab ||
    tab.expiresAt <= Date.now() ||
    tab.extension !== extension ||
    tab.sessionId !== identity.sessionId ||
    tab.windowId !== identity.windowId ||
    tab.instanceId !== identity.instanceId ||
    (identity.origin && tab.origin !== identity.origin)
  )
    return undefined;
  // The token is never returned to regular route callers or stored in tab metadata.
  return { appId: tab.appId, owner: tab.instanceId, release: () => connections.delete(token) };
}
