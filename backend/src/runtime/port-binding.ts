/**
 * Binding the backend's port.
 *
 * Another program may already hold it, so the backend walks forward to the next
 * free port and publishes the one it took in `.active-port.json`, where the
 * desktop shell and the UI look for it.
 *
 * The one program the backend must not step around is another copy of itself
 * serving the same data folder: two backends would share one database.
 */

import { readFileSync } from 'node:fs';

/** How many ports above the requested one are tried before giving up. */
export const PORT_FALLBACK_ATTEMPTS = 20;

const PEER_PROBE_TIMEOUT_MS = 2_000;

/** Bun names a taken port in `code`; its message does not contain the name. */
export function isAddressInUse(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 'EADDRINUSE'
  );
}

export interface RunningBackend {
  pid: number;
  port: number;
}

/**
 * The backend named by an active-port marker, but only if it answers health
 * checks with the marker's own pid. A stale marker, or one whose port now
 * belongs to some other program, yields null.
 */
export async function findRunningBackend(markerPath: string): Promise<RunningBackend | null> {
  try {
    const marker = JSON.parse(readFileSync(markerPath, 'utf-8')) as {
      pid?: unknown;
      port?: unknown;
      host?: unknown;
    };
    const { pid, port, host } = marker;
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid === process.pid) return null;
    if (typeof port !== 'number' || !Number.isInteger(port) || port <= 0 || port > 65_535) {
      return null;
    }
    const name = typeof host === 'string' && host ? host : '127.0.0.1';
    const authority = name.includes(':') && !name.startsWith('[') ? `[${name}]` : name;
    const response = await fetch(`http://${authority}:${port}/api/health`, {
      redirect: 'error',
      signal: AbortSignal.timeout(PEER_PROBE_TIMEOUT_MS),
    });
    const body = (await response.json()) as { data?: { pid?: unknown } };
    return body?.data?.pid === pid ? { pid, port } : null;
  } catch {
    // No marker, nothing listening, or an answer that is not ours.
    return null;
  }
}

/**
 * Calls `listen` on the requested port, then on each following port while the
 * failure is "address in use". Any other failure is thrown unchanged.
 */
export async function bindWithPortFallback<T>(
  requestedPort: number,
  listen: (port: number) => T,
  options: { activePortPath?: string } = {},
): Promise<{ server: T; port: number }> {
  const lastPort = Math.min(requestedPort + PORT_FALLBACK_ATTEMPTS, 65_535);
  let conflict: unknown;
  for (let port = requestedPort; port <= lastPort; port += 1) {
    try {
      return { server: listen(port), port };
    } catch (error: unknown) {
      if (!isAddressInUse(error)) throw error;
      if (conflict === undefined && options.activePortPath) {
        const peer = await findRunningBackend(options.activePortPath);
        if (peer) {
          throw new Error(
            `Another Koryphaios backend (pid ${peer.pid}) is already serving this data folder on port ${peer.port}.`,
            { cause: error },
          );
        }
      }
      conflict = error;
    }
  }
  throw new Error(
    `Ports ${requestedPort}-${lastPort} are all in use. Free one, or set KORYPHAIOS_PORT to another port.`,
    { cause: conflict },
  );
}
