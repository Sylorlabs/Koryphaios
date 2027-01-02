// Registry icons, inlined as data URIs. The packaged app's CSP does not allow
// third-party images, so the backend fetches them: registry host only, HTTPS,
// redirects refused, SVG only, size-capped. The UI paints them as a mask, so an
// icon can never execute or load anything.

import { serverLog } from '../../logger';

const ICON_HOST = 'cdn.agentclientprotocol.com';
const ICON_TIMEOUT_MS = 4_000;
const ICON_MAX_BYTES = 32 * 1024;
const ICON_RETRY_MS = 10 * 60 * 1000;

const cache = new Map<string, { data: string | null; expiresAt: number }>();

export function resetAcpIconCacheForTesting(): void {
  cache.clear();
}

export function isAllowedIconUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.host === ICON_HOST;
  } catch {
    return false;
  }
}

async function fetchIcon(url: string, fetchImpl: typeof fetch): Promise<string | null> {
  const response = await fetchImpl(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(ICON_TIMEOUT_MS),
    headers: { accept: 'image/svg+xml', 'user-agent': 'koryphaios' },
  });
  if (!response.ok) return null;
  if (!(response.headers.get('content-type') ?? '').includes('image/svg+xml')) return null;
  if (Number(response.headers.get('content-length') ?? '0') > ICON_MAX_BYTES) return null;
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0 || bytes.length > ICON_MAX_BYTES) return null;
  return `data:image/svg+xml;base64,${bytes.toString('base64')}`;
}

/** Data URI per icon URL. Never throws; a missing icon is simply absent. */
export async function loadAcpIcons(
  urls: readonly string[],
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  await Promise.all(
    [...new Set(urls)].filter(isAllowedIconUrl).map(async (url) => {
      const hit = cache.get(url);
      if (hit && hit.expiresAt > now()) {
        if (hit.data) out.set(url, hit.data);
        return;
      }
      let data: string | null = null;
      try {
        data = await fetchIcon(url, fetchImpl);
      } catch (err) {
        serverLog.debug(
          { err: err instanceof Error ? err.message : String(err) },
          'ACP agent icon fetch failed',
        );
      }
      // A good icon lives as long as the process; a failure is retried later.
      cache.set(url, { data, expiresAt: data ? Infinity : now() + ICON_RETRY_MS });
      if (data) out.set(url, data);
    }),
  );
  return out;
}
