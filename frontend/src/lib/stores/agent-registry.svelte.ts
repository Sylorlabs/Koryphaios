/**
 * Agent registry (ACP agents) state for Settings → Providers → Agents.
 *
 * Reads and writes only the routes in backend/src/routes/v1/agents.ts. Every
 * mutating route pushes `provider.status` over the WebSocket, so the provider
 * list and model pickers pick up an added or removed `acp:<id>` provider on
 * their own; this store only refreshes its own listing.
 */

import { apiFetch, parseJsonResponse } from '$lib/api.svelte';
import { apiUrl } from '$lib/utils/api-url';
import type {
  AgentListing,
  AgentProbeSummary,
  AgentRegistryListing,
  AgentRegistryMeta,
  CustomAgentInput,
  CustomAgentResult,
} from '$lib/utils/agent-registry';

/** Probes start the agent and wait for a handshake (20 s server timeout), and an
 *  `npx` command may download on first run, so the add/probe calls get room. */
const PROBE_TIMEOUT_MS = 60_000;

type ApiEnvelope<T> = { ok: boolean; data?: T; error?: string };

export type AgentMutationResult<T> = { ok: true; data: T } | { ok: false; error: string; status?: number };

function createAgentRegistryStore() {
  let agents = $state<AgentListing[]>([]);
  let registry = $state<AgentRegistryMeta | null>(null);
  let loading = $state(false);
  let loaded = $state(false);
  let error = $state<string | null>(null);
  let probing = $state<Set<string>>(new Set());
  let removing = $state<Set<string>>(new Set());
  let revision = 0;

  async function load(options: { refresh?: boolean } = {}): Promise<void> {
    const current = ++revision;
    loading = true;
    error = null;
    try {
      const res = await apiFetch(
        apiUrl(`/api/agents/registry${options.refresh ? '?refresh=1' : ''}`),
        {},
        30_000,
      );
      const body = await parseJsonResponse<ApiEnvelope<AgentRegistryListing>>(res);
      if (current !== revision) return;
      if (!res.ok || !body.ok || !body.data) {
        error = body.error || `Could not load agents (${res.status})`;
        return;
      }
      agents = Array.isArray(body.data.agents) ? body.data.agents : [];
      registry = body.data.registry ?? null;
      loaded = true;
    } catch (err) {
      if (current === revision) error = err instanceof Error ? err.message : 'Could not load agents';
    } finally {
      if (current === revision) loading = false;
    }
  }

  async function addCustom(input: CustomAgentInput): Promise<AgentMutationResult<CustomAgentResult>> {
    try {
      const res = await apiFetch(
        apiUrl('/api/agents/custom'),
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(input),
        },
        PROBE_TIMEOUT_MS,
      );
      const body = await parseJsonResponse<ApiEnvelope<CustomAgentResult>>(res);
      if (!res.ok || !body.ok || !body.data) {
        const fallback =
          res.status === 409
            ? 'An agent with this id already exists.'
            : res.status === 422
              ? 'The agent definition was refused.'
              : `Could not add the agent (${res.status})`;
        return { ok: false, error: body.error || fallback, status: res.status };
      }
      await load();
      return { ok: true, data: body.data };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Could not add the agent' };
    }
  }

  async function remove(id: string): Promise<AgentMutationResult<true>> {
    removing = new Set([...removing, id]);
    try {
      const res = await apiFetch(apiUrl(`/api/agents/custom/${encodeURIComponent(id)}`), {
        method: 'DELETE',
      });
      const body = await parseJsonResponse<ApiEnvelope<unknown>>(res);
      if (!res.ok || !body.ok) {
        return { ok: false, error: body.error || `Could not remove the agent (${res.status})`, status: res.status };
      }
      agents = agents.filter((agent) => !(agent.source === 'custom' && agent.id === id));
      await load();
      return { ok: true, data: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Could not remove the agent' };
    } finally {
      const next = new Set(removing);
      next.delete(id);
      removing = next;
    }
  }

  async function probe(id: string): Promise<AgentMutationResult<AgentProbeSummary>> {
    probing = new Set([...probing, id]);
    try {
      const res = await apiFetch(
        apiUrl(`/api/agents/${encodeURIComponent(id)}/probe`),
        { method: 'POST' },
        PROBE_TIMEOUT_MS,
      );
      const body = await parseJsonResponse<ApiEnvelope<AgentProbeSummary>>(res);
      if (!res.ok || !body.ok || !body.data) {
        return { ok: false, error: body.error || `Could not run the probe (${res.status})`, status: res.status };
      }
      const verdict = body.data;
      agents = agents.map((agent) =>
        agent.source === 'custom' && agent.id === id
          ? { ...agent, probe: verdict, status: verdict.ok ? 'ready' : 'probe-failed' }
          : agent,
      );
      return { ok: true, data: verdict };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Could not run the probe' };
    } finally {
      const next = new Set(probing);
      next.delete(id);
      probing = next;
    }
  }

  return {
    get agents() {
      return agents;
    },
    get registry() {
      return registry;
    },
    get loading() {
      return loading;
    },
    get loaded() {
      return loaded;
    },
    get error() {
      return error;
    },
    isProbing(id: string) {
      return probing.has(id);
    },
    isRemoving(id: string) {
      return removing.has(id);
    },
    load,
    addCustom,
    remove,
    probe,
  };
}

export const agentRegistryStore = createAgentRegistryStore();
