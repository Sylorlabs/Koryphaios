// /api/v1/mcp-registry — search the official MCP registry
// (registry.modelcontextprotocol.io) so users can discover and add MCP servers
// without knowing the exact command or URL upfront.
//
// The registry provides an unauthenticated read-only REST API. We proxy it
// through our backend to avoid CORS issues, keep the user's origin private,
// and allow future caching/rate-limiting. We only surface fields the add-server
// form needs; we never forward secrets or auth tokens.

import { Elysia, t } from 'elysia';
import { requireLocalRouteAuth } from '../../auth/local-route-auth';
import { FEATURED_MCP_SERVERS } from '../../mcp/featured-registry';
import { serverLog } from '../../logger';
import {
  DEFAULT_LIMIT,
  MAX_RESULTS,
  REGISTRY_BASE_URL,
  SEARCH_TIMEOUT_MS,
  mapSearchResult,
  type McpRegistrySearchResult,
  type RegistryListResponse,
} from '../../mcp/registry-search';

// Shared with the route's unit tests and the registry-search module.
export {
  buildCommand,
  mapSearchResult,
  pickBestPackage,
  pickBestRemote,
} from '../../mcp/registry-search';

export const mcpRegistryRoutes = new Elysia({ prefix: '/api/v1/mcp-registry' })
  .get('/featured', ({ request, set }) => {
    if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
    return { ok: true, data: FEATURED_MCP_SERVERS };
  })
  .get(
    '/search',
    async ({ request, set, query }) => {
      if (!requireLocalRouteAuth(request, set)) return { ok: false, error: 'Unauthorized' };
      const q = (query.q ?? '').trim();
      const limit = Math.min(
        Math.max(Math.floor(Number(query.limit ?? DEFAULT_LIMIT) || DEFAULT_LIMIT), 1),
        MAX_RESULTS,
      );
      const cursor = query.cursor ?? undefined;

      // An empty search is the official browse catalog, not the small featured
      // shortlist. Omit search entirely and retain the opaque cursor.
      const params = new URLSearchParams({
        limit: String(limit),
        version: 'latest',
      });
      if (q) params.set('search', q);
      if (cursor) params.set('cursor', cursor);

      const url = `${REGISTRY_BASE_URL}/v0.1/servers?${params.toString()}`;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), SEARCH_TIMEOUT_MS);

      try {
        const res = await fetch(url, {
          signal: controller.signal,
          headers: { Accept: 'application/json' },
        });
        if (!res.ok) {
          serverLog.warn(
            { status: res.status, query: q },
            'MCP registry search returned non-OK status',
          );
          set.status = 502;
          return {
            ok: false,
            error: `MCP registry returned ${res.status}`,
          };
        }
        const json = (await res.json()) as RegistryListResponse;
        if (!Array.isArray(json.servers)) {
          set.status = 502;
          return { ok: false, error: 'MCP registry returned an invalid catalog page' };
        }
        // Stable first-entry identity per page, even if upstream repeats a
        // name/version during pagination. Unsupported transport entries remain
        // absent rather than becoming implicit installation instructions.
        const seen = new Set<string>();
        const results: McpRegistrySearchResult[] = [];
        for (const item of json.servers) {
          if (!item || typeof item !== 'object') continue;
          const result = mapSearchResult(item);
          if (!result || seen.has(result.id)) continue;
          seen.add(result.id);
          results.push(result);
        }

        return {
          ok: true,
          data: {
            results,
            nextCursor:
              typeof json.metadata?.nextCursor === 'string' && json.metadata.nextCursor !== cursor
                ? json.metadata.nextCursor || null
                : null,
          },
        };
      } catch (err: unknown) {
        if (err instanceof Error && err.name === 'AbortError') {
          serverLog.warn({ query: q }, 'MCP registry search timed out');
          set.status = 504;
          return { ok: false, error: 'MCP registry search timed out' };
        }
        serverLog.error(
          { error: err instanceof Error ? err.message : String(err), query: q },
          'MCP registry search failed',
        );
        set.status = 502;
        return {
          ok: false,
          error: 'Failed to search the MCP registry',
        };
      } finally {
        clearTimeout(timeout);
      }
    },
    {
      query: t.Object({
        q: t.Optional(t.String()),
        limit: t.Optional(t.String()),
        cursor: t.Optional(t.String()),
      }),
    },
  );
