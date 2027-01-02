/**
 * MCP servers store — Svelte 5 runes
 *
 * Manages user-pluggable Model Context Protocol tool servers via the
 * /api/v1/mcp-servers CRUD API. Env var values are never stored client-side;
 * only keys are surfaced from the backend's masked secret store.
 */

import { apiFetch, parseJsonResponse } from '$lib/api.svelte';
import { apiUrl } from '$lib/utils/api-url';
import { toastStore } from './toast.svelte';

/**
 * OAuth state for a remote server. Contains no token material — the backend
 * never sends a token to the client.
 */
export interface McpOAuthStatus {
  authorized: boolean;
  scope?: string;
  expiresAt?: number;
  expired: boolean;
  refreshable: boolean;
  resource?: string;
  /** A live connection was rejected with 401; the user must re-authorize. */
  needsAuthorization: boolean;
}

/**
 * What a server needs before it works, and how the user supplies it.
 *   none    — works immediately
 *   env     — required environment variables (local stdio servers)
 *   headers — a credential in a request header
 *   oauth   — Koryphaios can register itself and open a browser sign-in
 *   manual  — the user must create their own app and paste client ID/secret
 *   unknown — a hand-added remote server with no credential configured
 */
export type McpAuthKind = 'none' | 'env' | 'oauth' | 'manual' | 'headers' | 'unknown';

export interface McpAuthRequirement {
  kind: McpAuthKind;
  /** Short label, e.g. "Sign in with Notion". */
  label: string;
  /** One sentence stating exactly what the user has to do. */
  detail: string;
}

export interface McpServerStatus {
  name: string;
  registryId?: string;
  transport: 'stdio' | 'sse';
  connected: boolean;
  toolCount: number;
  protocolVersion?: string;
  lastError?: string | null;
  configured: boolean;
  oauth?: McpOAuthStatus;
  auth?: McpAuthRequirement;
}

export interface McpServerTestResult {
  connected: boolean;
  tools: string[];
  protocolVersion?: string;
  error?: string;
}

export interface McpServerInput {
  name: string;
  type: 'stdio' | 'sse';
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  addedBy?: string;
}

export interface McpRegistrySearchResult {
  id: string;
  name: string;
  title: string;
  description: string;
  version: string;
  websiteUrl: string | null;
  repositoryUrl: string | null;
  transport: 'stdio' | 'sse';
  command: string | null;
  args: string[];
  envVars: Array<{
    name: string;
    description: string;
    isRequired: boolean;
    isSecret: boolean;
    defaultValue: string | null;
  }>;
  url: string | null;
  headerVars: Array<{
    name: string;
    description: string;
    isSecret: boolean;
  }>;
  /** Curated grouping for featured registry entries. */
  category?: string;
  /** What the user will have to do to make this server work. */
  auth?: McpAuthRequirement;
}

type McpListResponse = { ok?: boolean; data?: McpServerStatus[]; error?: string };
type McpStatusResponse = { ok?: boolean; data?: unknown; error?: string };
type McpTestResponse = { ok?: boolean; data?: McpServerTestResult; error?: string };
type McpEnvResponse = {
  ok?: boolean;
  data?: { keys: string[]; valuesMasked: true };
  error?: string;
};
type McpRegistrySearchResponse = {
  ok?: boolean;
  data?: { results: McpRegistrySearchResult[]; nextCursor: string | null };
  error?: string;
};
type McpRegistryFeaturedResponse = {
  ok?: boolean;
  data?: McpRegistrySearchResult[];
  error?: string;
};
type McpOAuthStartResponse = {
  ok?: boolean;
  data?: {
    authorizationUrl: string;
    authorizationHost: string;
    scopes: string[];
    resourceName?: string;
    expiresInSeconds: number;
  };
  error?: string;
  /** Present when the flow failed; tells the UI what to ask for next. */
  code?: string;
};

/**
 * Why a server cannot be authorized automatically. The UI reveals the manual
 * client-credential form only for this case, so a server that supports dynamic
 * registration never asks the user for credentials it does not need.
 */
export type McpAuthBlocker =
  | 'dynamic_registration_unavailable'
  | 'resource_metadata_unavailable'
  | 'authorization_server_metadata_unavailable'
  | 'pkce_unsupported'
  | 'authorization_denied'
  | 'state_mismatch'
  | 'token_exchange_failed'
  | 'network';
type McpOAuthCompleteResponse = {
  ok?: boolean;
  data?: { oauth: McpOAuthStatus; pending?: boolean };
  error?: string;
};

function createMcpServersStore() {
  let servers = $state<McpServerStatus[]>([]);
  let loading = $state(false);
  let error = $state<string | undefined>(undefined);

  async function loadAll(): Promise<void> {
    loading = true;
    error = undefined;
    try {
      const res = await apiFetch(apiUrl('/api/v1/mcp-servers'));
      const json = await parseJsonResponse<McpListResponse>(res);
      if (!json?.ok || !Array.isArray(json.data)) {
        throw new Error(json?.error ?? 'Could not load MCP servers');
      }
      servers = json.data;
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not load MCP servers';
      toastStore.error(error);
    } finally {
      loading = false;
    }
  }

  async function addServer(input: McpServerInput): Promise<boolean> {
    loading = true;
    error = undefined;
    try {
      const res = await apiFetch(apiUrl('/api/v1/mcp-servers'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      });
      const json = await parseJsonResponse<McpStatusResponse>(res);
      if (!json?.ok) throw new Error(json?.error ?? 'Could not add MCP server');
      toastStore.success(`MCP server "${input.name}" added`);
      await loadAll();
      return true;
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not add MCP server';
      toastStore.error(error);
      return false;
    } finally {
      loading = false;
    }
  }

  async function updateServer(name: string, input: McpServerInput): Promise<boolean> {
    loading = true;
    error = undefined;
    try {
      const res = await apiFetch(apiUrl(`/api/v1/mcp-servers/${encodeURIComponent(name)}`), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      });
      const json = await parseJsonResponse<McpStatusResponse>(res);
      if (!json?.ok) throw new Error(json?.error ?? 'Could not update MCP server');
      toastStore.success(`MCP server "${name}" updated`);
      await loadAll();
      return true;
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not update MCP server';
      toastStore.error(error);
      return false;
    } finally {
      loading = false;
    }
  }

  async function removeServer(name: string): Promise<boolean> {
    loading = true;
    error = undefined;
    try {
      const res = await apiFetch(apiUrl(`/api/v1/mcp-servers/${encodeURIComponent(name)}`), {
        method: 'DELETE',
      });
      const json = await parseJsonResponse<McpStatusResponse>(res);
      if (!json?.ok) throw new Error(json?.error ?? 'Could not remove MCP server');
      toastStore.success(`MCP server "${name}" removed`);
      await loadAll();
      return true;
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not remove MCP server';
      toastStore.error(error);
      return false;
    } finally {
      loading = false;
    }
  }

  async function testServer(name: string): Promise<McpServerTestResult | null> {
    try {
      const res = await apiFetch(apiUrl(`/api/v1/mcp-servers/${encodeURIComponent(name)}/test`), {
        method: 'POST',
      });
      const json = await parseJsonResponse<McpTestResponse>(res);
      if (!json?.ok) throw new Error(json?.error ?? 'Could not test MCP server');
      const result = json.data;
      if (result?.connected) {
        toastStore.success(
          `MCP server "${name}" connected (${result.tools.length} tool${result.tools.length === 1 ? '' : 's'})`,
        );
      } else {
        toastStore.warning(`MCP server "${name}" test failed: ${result?.error ?? 'not connected'}`);
      }
      return result ?? null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not test MCP server';
      toastStore.error(msg);
      return null;
    }
  }

  async function reloadServer(name: string): Promise<boolean> {
    loading = true;
    error = undefined;
    try {
      const res = await apiFetch(apiUrl(`/api/v1/mcp-servers/${encodeURIComponent(name)}/reload`), {
        method: 'POST',
      });
      const json = await parseJsonResponse<McpStatusResponse>(res);
      if (!json?.ok) throw new Error(json?.error ?? 'Could not reload MCP server');
      toastStore.success(`MCP server "${name}" reloaded`);
      await loadAll();
      return true;
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not reload MCP server';
      toastStore.error(error);
      return false;
    } finally {
      loading = false;
    }
  }

  async function getEnvKeys(name: string): Promise<string[]> {
    try {
      const res = await apiFetch(apiUrl(`/api/v1/mcp-servers/${encodeURIComponent(name)}/env`));
      const json = await parseJsonResponse<McpEnvResponse>(res);
      if (!json?.ok || !json.data) throw new Error(json?.error ?? 'Could not load env keys');
      return Array.isArray(json.data.keys) ? json.data.keys : [];
    } catch (err) {
      toastStore.error(err instanceof Error ? err.message : 'Could not load env keys');
      return [];
    }
  }

  let registryResults = $state<McpRegistrySearchResult[]>([]);
  let registrySearching = $state(false);
  let registryError = $state<string | undefined>(undefined);
  let registryNextCursor = $state<string | null>(null);
  let registryQuery = $state('');
  let registryPage = $state(1);
  let registryLastPage = $state<number | null>(null);
  let registryMaxPage = $state(1);
  /** Monotonic token so a slow response from a stale query or page is ignored. */
  let registryRequestSeq = 0;

  interface RegistryPageData {
    results: McpRegistrySearchResult[];
    nextCursor: string | null;
  }

  // The registry paginates with opaque cursors, so page numbers are backed by a
  // cursor chain: page N needs the cursor returned by page N-1. Pages already
  // visited stay cached so moving back or jumping within known pages is instant.
  let registryPageCache = new Map<number, RegistryPageData>();

  async function fetchRegistryPage(q: string, cursor: string | null): Promise<RegistryPageData> {
    const params = new URLSearchParams({ limit: '20' });
    if (q) params.set('q', q);
    if (cursor) params.set('cursor', cursor);
    const res = await apiFetch(apiUrl(`/api/v1/mcp-registry/search?${params.toString()}`));
    const json = await parseJsonResponse<McpRegistrySearchResponse>(res);
    if (!json?.ok || !json.data) throw new Error(json?.error ?? 'Registry search failed');
    if (!Array.isArray(json.data.results)) throw new Error('Invalid registry catalog page');
    return {
      results: json.data.results,
      nextCursor: typeof json.data.nextCursor === 'string' ? json.data.nextCursor || null : null,
    };
  }

  function stableRegistryPage(page: number, data: RegistryPageData): RegistryPageData {
    const seen = new Set<string>();
    const cursors = new Set<string>();
    for (const [number, previous] of registryPageCache) {
      if (number >= page) continue;
      for (const result of previous.results) seen.add(result.id);
      if (previous.nextCursor) cursors.add(previous.nextCursor);
    }
    return {
      results: data.results.filter((result) => {
        if (!result?.id || seen.has(result.id)) return false;
        seen.add(result.id);
        return true;
      }),
      // Stop a repeating cursor chain instead of looping through empty pages.
      nextCursor: data.nextCursor && !cursors.has(data.nextCursor) ? data.nextCursor : null,
    };
  }

  async function searchRegistry(query: string): Promise<void> {
    const q = query.trim();
    const seq = ++registryRequestSeq;
    registryQuery = q;
    registryError = undefined;
    registryPageCache = new Map();
    registryPage = 1;
    registryLastPage = null;
    registryMaxPage = 1;
    registryNextCursor = null;
    registrySearching = true;
    registryResults = [];
    try {
      const response = await fetchRegistryPage(q, null);
      if (seq !== registryRequestSeq) return;
      const data = stableRegistryPage(1, response);
      registryPageCache.set(1, data);
      registryResults = data.results;
      registryNextCursor = data.nextCursor;
      if (!data.nextCursor) registryLastPage = 1;
    } catch (err) {
      if (seq !== registryRequestSeq) return;
      registryError = err instanceof Error ? err.message : 'Registry search failed';
      toastStore.error(registryError);
    } finally {
      if (seq === registryRequestSeq) registrySearching = false;
    }
  }

  async function goToRegistryPage(page: number): Promise<void> {
    const q = registryQuery.trim();
    if (!Number.isFinite(page)) return;
    // Page numbers are cursor-backed; one user jump must not trigger an
    // unbounded chain of upstream requests to unknown pages.
    const target = Math.min(
      Math.max(1, Math.floor(page)),
      registryLastPage ?? registryMaxPage + 10,
    );
    const seq = ++registryRequestSeq;
    registrySearching = true;
    registryError = undefined;
    let resolvedPage = 1;
    let data: RegistryPageData | null = null;
    try {
      // Walk forward from the nearest cached page, fetching only what is missing.
      for (let p = 1; p <= target; p++) {
        let entry = registryPageCache.get(p);
        if (!entry) {
          if (p === 1) {
            entry = await fetchRegistryPage(q, null);
          } else {
            const previous = registryPageCache.get(p - 1);
            if (!previous || !previous.nextCursor) break;
            entry = await fetchRegistryPage(q, previous.nextCursor);
          }
          if (seq !== registryRequestSeq) return;
          entry = stableRegistryPage(p, entry);
          registryPageCache.set(p, entry);
        }
        resolvedPage = p;
        data = entry;
        if (p < target && !entry.nextCursor) break;
      }
      if (seq !== registryRequestSeq) return;
      registryPage = resolvedPage;
      registryMaxPage = Math.max(registryMaxPage, resolvedPage);
      registryResults = data?.results ?? [];
      registryNextCursor = data?.nextCursor ?? null;
      if (data && !data.nextCursor) registryLastPage = resolvedPage;
    } catch (err) {
      if (seq !== registryRequestSeq) return;
      registryError = err instanceof Error ? err.message : 'Registry search failed';
      toastStore.error(registryError);
    } finally {
      if (seq === registryRequestSeq) registrySearching = false;
    }
  }

  function clearRegistry(): void {
    registryRequestSeq++;
    registryResults = [];
    registryNextCursor = null;
    registryError = undefined;
    registryQuery = '';
    registryPage = 1;
    registryLastPage = null;
    registryMaxPage = 1;
    registryPageCache = new Map();
    registrySearching = false;
  }

  let featuredServers = $state<McpRegistrySearchResult[]>([]);
  let featuredLoading = $state(false);
  let featuredError = $state<string | undefined>(undefined);

  async function loadFeatured(): Promise<void> {
    if (featuredServers.length > 0 || featuredLoading) return;
    featuredLoading = true;
    featuredError = undefined;
    try {
      const res = await apiFetch(apiUrl('/api/v1/mcp-registry/featured'));
      const json = await parseJsonResponse<McpRegistryFeaturedResponse>(res);
      if (!json?.ok || !Array.isArray(json.data)) {
        throw new Error(json?.error ?? 'Could not load featured MCP servers');
      }
      featuredServers = json.data;
    } catch (err) {
      featuredError = err instanceof Error ? err.message : 'Could not load featured MCP servers';
    } finally {
      featuredLoading = false;
    }
  }

  /**
   * Begin an OAuth flow for a remote server. The backend binds a loopback
   * listener and registers a client, then hands back the provider URL the user
   * must open. Nothing is stored until `completeAuthorization` succeeds.
   */
  let authorizingName = $state<string | null>(null);
  /** Set when a server cannot authorize automatically, so the UI can ask for
   *  the user's own app credentials instead of failing silently. */
  let authBlocker = $state<{ server: string; code: string; message: string } | null>(null);

  async function startAuthorization(
    name: string,
    manualClient?: { clientId: string; clientSecret?: string },
  ): Promise<string | null> {
    authorizingName = name;
    authBlocker = null;
    try {
      const res = await apiFetch(
        apiUrl(`/api/v1/mcp-servers/${encodeURIComponent(name)}/oauth/start`),
        {
          method: 'POST',
          headers: manualClient ? { 'Content-Type': 'application/json' } : undefined,
          body: manualClient ? JSON.stringify(manualClient) : undefined,
        },
      );
      const json = await parseJsonResponse<McpOAuthStartResponse>(res);
      if (!json?.ok || !json.data?.authorizationUrl) {
        // Keep the blocker so the UI can explain the next step; a generic toast
        // would leave the user with no way forward.
        authBlocker = {
          server: name,
          code: json?.code ?? 'unknown',
          message: json?.error ?? 'Could not start authorization',
        };
        toastStore.error(authBlocker.message);
        return null;
      }
      return json.data.authorizationUrl;
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not start authorization';
      authBlocker = { server: name, code: 'network', message };
      toastStore.error(message);
      return null;
    } finally {
      authorizingName = null;
    }
  }

  /**
   * Finish the flow. Resolves once the browser redirect has been exchanged for
   * a token. Returns false when the user has not completed consent yet, which
   * is a normal waiting state rather than an error.
   */
  async function completeAuthorization(name: string): Promise<boolean> {
    try {
      const res = await apiFetch(
        apiUrl(`/api/v1/mcp-servers/${encodeURIComponent(name)}/oauth/complete`),
        { method: 'POST' },
      );
      const json = await parseJsonResponse<McpOAuthCompleteResponse>(res);
      if (!json?.ok) throw new Error(json?.error ?? 'Authorization did not complete');
      // The user is still consenting in the browser; keep polling quietly.
      if (json.data?.pending) return false;
      const scope = json.data?.oauth?.scope;
      toastStore.success(`MCP server "${name}" authorized${scope ? ` (${scope})` : ''}`);
      await loadAll();
      return true;
    } catch (err) {
      toastStore.error(err instanceof Error ? err.message : 'Authorization did not complete');
      return false;
    }
  }

  async function cancelAuthorization(name: string): Promise<void> {
    try {
      await apiFetch(apiUrl(`/api/v1/mcp-servers/${encodeURIComponent(name)}/oauth/cancel`), {
        method: 'POST',
      });
    } catch {
      // Cancelling is best effort; a stale flow expires on its own.
    }
  }

  /** Revoke at the provider and delete the stored token. */
  async function disconnectAuthorization(name: string): Promise<boolean> {
    try {
      const res = await apiFetch(apiUrl(`/api/v1/mcp-servers/${encodeURIComponent(name)}/oauth`), {
        method: 'DELETE',
      });
      const json = await parseJsonResponse<{
        ok?: boolean;
        data?: { revoked?: boolean };
        error?: string;
      }>(res);
      if (!json?.ok) throw new Error(json?.error ?? 'Could not disconnect');
      toastStore.success(`MCP server "${name}" disconnected`);
      await loadAll();
      return true;
    } catch (err) {
      toastStore.error(err instanceof Error ? err.message : 'Could not disconnect');
      return false;
    }
  }

  return {
    get servers() {
      return servers;
    },
    get loading() {
      return loading;
    },
    get error() {
      return error;
    },
    loadAll,
    addServer,
    updateServer,
    removeServer,
    testServer,
    reloadServer,
    getEnvKeys,
    // OAuth
    get authorizingName() {
      return authorizingName;
    },
    get authBlocker() {
      return authBlocker;
    },
    clearAuthBlocker(serverName: string): void {
      if (authBlocker?.server === serverName) authBlocker = null;
    },
    startAuthorization,
    completeAuthorization,
    cancelAuthorization,
    disconnectAuthorization,
    // Registry search
    get registryResults() {
      return registryResults;
    },
    get registrySearching() {
      return registrySearching;
    },
    get registryError() {
      return registryError;
    },
    get registryNextCursor() {
      return registryNextCursor;
    },
    get registryQuery() {
      return registryQuery;
    },
    set registryQuery(value: string) {
      registryQuery = value;
    },
    get registryPage() {
      return registryPage;
    },
    get registryLastPage() {
      return registryLastPage;
    },
    get registryMaxPage() {
      return registryMaxPage;
    },
    searchRegistry,
    goToRegistryPage,
    clearRegistry,
    // Featured (curated) registry entries
    get featuredServers() {
      return featuredServers;
    },
    get featuredLoading() {
      return featuredLoading;
    },
    get featuredError() {
      return featuredError;
    },
    loadFeatured,
  };
}

export const mcpServersStore = createMcpServersStore();
