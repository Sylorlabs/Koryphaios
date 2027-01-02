/**
 * Fetch-and-extend composition for the pinned Codebuff store agent.
 *
 * The SDK cannot append toolNames to a published store agent: the public
 * `agent` string resolves to the upstream template verbatim, and its custom
 * tool filter drops anything the template does not list. But `run()` also
 * accepts an object-form AgentDefinition, and the store API serves the pinned
 * template to any authenticated key. So the honest composition is:
 *
 *   1. fetch the exact pinned `codebuff/base@0.0.16` template over the same
 *      authenticated store API the SDK itself uses,
 *   2. extend its toolNames with the Kory control-plane custom tools,
 *   3. hand the object to `run()` — behavior identical to the pinned agent
 *      plus working Notes/delegation tools.
 *
 * Nothing is vendored: prompts, handleSteps, spawnable agents and the model
 * stay upstream-owned and pinned, so upstream drift is impossible by
 * construction. If the fetch fails the turn fails closed with the real reason
 * rather than silently degrading to a Notes-less agent.
 */

import type { AgentDefinition } from '@codebuff/sdk';
import { KORY_CUSTOM_TOOL_NAMES } from './codebuff-custom-tool-names';

export const CODEBUFF_STORE_API = 'https://www.codebuff.com/api/v1/agents';
/** Local definitions must be lowercase letters/numbers/hyphens. */
export const KORY_CODEBUFF_AGENT_ID = 'kory-codebuff-base';

const FETCH_TIMEOUT_MS = 10_000;

export interface ParsedStoreAgentId {
  publisherId: string;
  agentId: string;
  version?: string;
}

export function parseStoreAgentId(fullId: string): ParsedStoreAgentId | null {
  const match = /^([a-z0-9-]+)\/([a-z0-9-]+)(?:@([a-z0-9.-]+))?$/i.exec(fullId.trim());
  if (!match) return null;
  return { publisherId: match[1], agentId: match[2], version: match[3] };
}

export interface StoreAgentTemplate {
  version: string;
  template: Record<string, unknown>;
}

function validateStoreTemplate(body: unknown, fullId: string): StoreAgentTemplate {
  if (typeof body !== 'object' || body === null) {
    throw new Error(`The Codebuff store returned an invalid agent payload for ${fullId}`);
  }
  const envelope = body as { version?: unknown; data?: unknown };
  if (typeof envelope.version !== 'string' || typeof envelope.data !== 'object' || !envelope.data) {
    throw new Error(`The Codebuff store returned an invalid agent payload for ${fullId}`);
  }
  const template = envelope.data as Record<string, unknown>;
  // The SDK re-validates against its own schema at run time; this check only
  // fails closed early on a payload that cannot plausibly be the pinned agent.
  if (!Array.isArray(template.toolNames)) {
    throw new Error(`The pinned Codebuff agent ${fullId} has no toolNames to extend`);
  }
  return { version: envelope.version, template };
}

// Store versions are immutable, so one successful fetch per version serves the
// process lifetime. Negative results are never cached: a transient network
// failure must not poison later turns.
const templateCache = new Map<string, StoreAgentTemplate>();
const inFlight = new Map<string, Promise<StoreAgentTemplate>>();

export function clearCodebuffBaseAgentCacheForTesting(): void {
  templateCache.clear();
  inFlight.clear();
}

export async function fetchStoreAgentTemplate(
  apiKey: string,
  fullId: string,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<StoreAgentTemplate> {
  const parsed = parseStoreAgentId(fullId);
  if (!parsed) throw new Error(`Invalid Codebuff store agent id: ${fullId}`);
  const cacheKey = `${parsed.publisherId}/${parsed.agentId}@${parsed.version ?? 'latest'}`;
  const cached = templateCache.get(cacheKey);
  if (cached) return cached;
  const pending = inFlight.get(cacheKey);
  if (pending) return pending;

  const fetchImpl = options.fetchImpl ?? fetch;
  const promise = (async () => {
    const url = `${CODEBUFF_STORE_API}/${parsed.publisherId}/${parsed.agentId}/${
      parsed.version ?? 'latest'
    }`;
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      redirect: 'error',
      signal: AbortSignal.any(
        [AbortSignal.timeout(FETCH_TIMEOUT_MS), ...(options.signal ? [options.signal] : [])].filter(
          Boolean,
        ),
      ),
    });
    if (!response.ok) {
      throw new Error(
        `The pinned Codebuff agent ${cacheKey} could not be loaded (store returned ${response.status}). ` +
          'Koryphaios extends the pinned template with its Notes tools, so the turn cannot start without it.',
      );
    }
    return validateStoreTemplate(await response.json(), cacheKey);
  })();

  inFlight.set(cacheKey, promise);
  try {
    const result = await promise;
    templateCache.set(cacheKey, result);
    return result;
  } finally {
    inFlight.delete(cacheKey);
  }
}

/** Compose the pinned store template with the Kory control-plane tool names.
 *  The clone is per-turn: a run must never mutate the cached template. */
export function extendStoreAgentWithKoryTools(
  store: StoreAgentTemplate,
  localId: string = KORY_CODEBUFF_AGENT_ID,
): AgentDefinition {
  const template = structuredClone(store.template) as Record<string, unknown> & {
    toolNames: unknown[];
  };
  const existing = new Set(template.toolNames.filter((name) => typeof name === 'string'));
  for (const name of KORY_CUSTOM_TOOL_NAMES) existing.add(name);
  return {
    ...template,
    id: localId,
    version: store.version,
    toolNames: [...existing],
  } as unknown as AgentDefinition;
}

/** One-call composition used by the provider: fetch (cached) then extend. */
export async function resolveKoryCodebuffAgent(
  apiKey: string,
  fullId: string,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<AgentDefinition> {
  const store = await fetchStoreAgentTemplate(apiKey, fullId, options);
  return extendStoreAgentWithKoryTools(store);
}
