import { isIP } from 'node:net';

/**
 * Host-header policy for the local API.
 *
 * The API authenticates the *peer*: `/api/auth/session` hands a `*` bearer to
 * anything arriving from a private address. A browser that an attacker has
 * DNS-rebound onto 127.0.0.1 has exactly that peer, so the address cannot tell
 * the desktop app from a page the user merely visited. The `Host` header can:
 * a legitimate client asks for `localhost`, an IP literal, or a name the
 * operator configured, while the rebound page keeps asking for the attacker's
 * name because the browser holds the origin it loaded.
 *
 * Served names, in order of precedence:
 *   - loopback names (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`)
 *   - any IP literal — a caller can only reach one the server actually bound
 *   - the configured bind address, when it is a concrete address or name
 *   - `KORYPHAIOS_ALLOWED_HOSTS`, a comma-separated allowlist for reverse-proxy
 *     and mDNS deployments
 */

const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '::1']);

export interface HostPolicy {
  /** `server.host`/`KORYPHAIOS_HOST`: also a legal name for this server. */
  bindHost?: string | null;
  /** Operator-declared names, e.g. behind a reverse proxy. */
  allowedHosts?: readonly string[];
}

function stripTrailingDot(name: string): string {
  return name.endsWith('.') ? name.slice(0, -1) : name;
}

/**
 * Hostname part of a `Host`/`:authority` value, lowercased, or `null` when the
 * value cannot be a legal authority. An unbracketed IPv6 literal is refused
 * rather than reinterpreted.
 */
export function hostHeaderName(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim().toLowerCase();
  if (!raw) return null;

  let name: string;
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end < 0) return null;
    const rest = raw.slice(end + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) return null;
    name = raw.slice(0, end + 1);
  } else {
    const colon = raw.indexOf(':');
    if (colon === -1) {
      name = raw;
    } else if (colon === raw.lastIndexOf(':')) {
      name = raw.slice(0, colon);
    } else {
      // Unbracketed IPv6 is not a legal authority; refuse rather than guess.
      return null;
    }
  }
  const trimmed = stripTrailingDot(name);
  return trimmed ? trimmed : null;
}

function bareHostname(name: string): string {
  return name.startsWith('[') && name.endsWith(']') ? name.slice(1, -1) : name;
}

/** True for `localhost`, any `*.localhost` name (RFC 6761), 127.0.0.0/8, `::1`. */
export function isLoopbackHostname(name: string): boolean {
  const bare = bareHostname(stripTrailingDot(name.toLowerCase()));
  if (LOOPBACK_NAMES.has(bare)) return true;
  if (bare.endsWith('.localhost')) return true;
  return isIP(bare) === 4 && bare.startsWith('127.');
}

function normalizeConfiguredName(entry: string): string | null {
  const name = hostHeaderName(entry);
  if (!name) return null;
  return bareHostname(name);
}

/**
 * Whether the request named a host this server answers to. Missing or
 * malformed `Host` headers are refused: HTTP/1.1 always carries one, and a
 * request that cannot say which server it wants must not be trusted with data.
 */
export function isAllowedRequestHost(
  hostHeader: string | null | undefined,
  policy: HostPolicy = {},
): boolean {
  const name = hostHeaderName(hostHeader);
  if (!name) return false;
  if (isLoopbackHostname(name)) return true;

  const bare = bareHostname(name);
  if (isIP(bare) !== 0) return true;

  const configured = [...(policy.allowedHosts ?? []), policy.bindHost ?? '']
    .map(normalizeConfiguredName)
    .filter((entry): entry is string => entry !== null);
  return configured.includes(bare);
}

/**
 * Whether a browser `Origin` may call the session bootstrap. Non-browser
 * clients (CLI, desktop shell, health probes) send no `Origin` and are covered
 * by the peer and Host checks instead.
 */
export function isAllowedBootstrapOrigin(
  originHeader: string | null | undefined,
  requestUrl: string,
  allowedOrigins: readonly string[] = [],
): boolean {
  const origin = (originHeader ?? '').trim();
  if (!origin) return true;
  // A sandboxed iframe or file:// page: an opaque origin is never first-party.
  if (origin === 'null') return false;
  if (allowedOrigins.includes(origin)) return true;

  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;

  try {
    const target = new URL(requestUrl);
    // Same origin: the backend serves the SPA in production.
    if (parsed.host === target.host) return true;
  } catch {
    return false;
  }

  // A loopback dev server (Vite) is first-party even on another port.
  return isLoopbackHostname(parsed.hostname);
}
