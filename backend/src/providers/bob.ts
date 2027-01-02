/**
 * IBM Bob — OpenAI-compatible inference API on an IBM Bob API key.
 *
 * Official docs facts:
 *   - Inference base: https://api.us-east.bob.ibm.com/inference/v1
 *   - Chat: POST {base}/chat/completions (Chat Completions shape).
 *   - Catalog: GET {base}/model/info. Rows are LiteLLM-style:
 *     `{ data: [{ model_name, litellm_params?, model_info: {
 *       exposed?, max_input_tokens?, max_output_tokens?, max_tokens?,
 *       supports_vision?, supports_reasoning?, ...,
 *       input_cost_per_token?, output_cost_per_token?, ... } }] }`.
 *   - Auth: `Authorization: Apikey <key>` for API keys. General API keys need
 *     `x-team-id` for inference; Inference-scoped keys do not. Some hosts also
 *     require `x-instance-id`. Both are honored from env or configured headers.
 *   - Bob's API rejects OpenAI-only extension fields such as `store`,
 *     `prompt_cache_key` and `tools[].function.strict`, and expects
 *     `max_tokens` rather than `max_completion_tokens`.
 *   - The catalog publishes no reasoning flags. Community evidence shows the
 *     `premium` route returns `reasoning_content` when sent
 *     `reasoning_effort`; that route gets the documented low/medium/high
 *     ladder, and any catalog-published reasoning flags are honored for all
 *     routes.
 *   - Billing is in Bobcoins ($0.50/Bobcoin). Catalog per-token prices win when
 *     present; otherwise the measured flat per-route Bobcoin rates are used.
 *     There is no API-key balance endpoint (the profile endpoint is SSO-only),
 *     so no balance probe is invented here.
 */

import { createHash } from 'node:crypto';
import type { ModelDef, ProviderConfig } from '@koryphaios/shared';
import { recordProviderModelPricing } from '../pricing';
import { OpenAIProvider } from './openai';

/** IBM Bob's OpenAI-compatible inference and model catalog surface. */
export const BOB_BASE_URL = 'https://api.us-east.bob.ibm.com/inference/v1';

/**
 * Cloudflare WAF in front of Bob blocks generic/browser-looking user agents
 * (including `Koryphaios/1.0` and `curl`) with an HTML 403 challenge. A
 * provider-style agent token is allowed, as verified live against Bob.
 */
export const BOB_USER_AGENT = 'kory-bob-provider/1.0';

/** USD value of one IBM Bobcoin. */
const BOBCOIN_USD = 0.5;

/** Measured flat Bobcoin rates per million tokens by route. */
const DEFAULT_BOBCOINS_PER_MILLION = 2;
const BOB_ROUTE_BOBCOINS: Readonly<Record<string, number>> = {
  premium: 2,
  'premium-ide': 2,
  'premium-shell': 2,
  'wxO-model': 2,
  background: 2,
  security: 2,
  fast: 0.8333,
  explorer: 0.8333,
  ultra: 2,
  'dev-sec-ops-premium': 2,
  'dev-sec-ops-premium-west': 2,
  'gpt-oss-20b': 0,
  'openai/gpt-oss-20b': 0,
};

/** Friendly names for Bob's exposed routes. Unknown routes keep their id. */
const BOB_MODEL_LABELS: Readonly<Record<string, string>> = {
  premium: 'IBM Bob Premium',
  'premium-ide': 'IBM Bob Premium IDE',
  'premium-shell': 'IBM Bob Premium Shell',
  fast: 'IBM Bob Fast',
  explorer: 'IBM Bob Explorer',
  'wxO-model': 'IBM Bob wxO',
  ultra: 'IBM Bob Ultra',
  'dev-sec-ops-premium': 'IBM Bob DevSecOps Premium',
  'dev-sec-ops-premium-west': 'IBM Bob DevSecOps Premium West',
  background: 'IBM Bob Background',
  security: 'IBM Bob Security',
  'gpt-oss-20b': 'IBM Bob GPT-OSS 20B',
  'openai/gpt-oss-20b': 'IBM Bob GPT-OSS 20B',
};

/** Routes observed to honor reasoning_effort even though the catalog omits flags. */
const OBSERVED_REASONING_ROUTES = new Set(['premium']);
const REASONING_LEVELS = ['low', 'medium', 'high'] as const;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asTrimmedString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function asPositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function asNonNegativeNumber(value: unknown): number | undefined {
  const parsed = typeof value === 'string' ? Number.parseFloat(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function firstBoolean(...values: unknown[]): boolean | undefined {
  for (const value of values) {
    if (typeof value === 'boolean') return value;
  }
  return undefined;
}

function looksLikeJwt(token: string): boolean {
  return token.split('.').length === 3 && token.startsWith('eyJ');
}

function envHeader(...names: string[]): string | undefined {
  for (const name of names) {
    const value = process.env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

export interface BobRouting {
  instanceId?: string;
  teamId?: string;
}

const BOB_ROUTING_TTL_MS = 24 * 60 * 60 * 1000;
const BOB_ROUTING_FAILURE_TTL_MS = 5 * 60 * 1000;
const routingCache = new Map<string, { expiresAt: number; routing: BobRouting | undefined }>();

/** Test seam: clear the cached `/admin/v1/profile` routing lookup. */
export function __resetBobRoutingCacheForTesting(): void {
  routingCache.clear();
}

function bobOrigin(baseUrl: string): string {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return new URL(BOB_BASE_URL).origin;
  }
}

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target && value.trim()) return value.trim();
  }
  return undefined;
}

function configuredRouting(
  customHeaders?: Record<string, string> | null,
): BobRouting {
  const headers = customHeaders ?? {};
  return {
    instanceId:
      envHeader('BOB_INSTANCE_ID', 'IBM_BOB_INSTANCE_ID') ?? headerValue(headers, 'x-instance-id'),
    teamId: envHeader('BOB_TEAM_ID', 'IBM_BOB_TEAM_ID') ?? headerValue(headers, 'x-team-id'),
  };
}

/**
 * Resolve IBM Bob's routing headers. General API keys need `x-instance-id` and
 * `x-team-id` for inference, so when either is missing this reads
 * `GET /admin/v1/profile` (the same lookup Bob Shell uses) and caches the
 * result. Failures are best-effort and cached briefly so catalog probes and
 * requests still proceed with whatever headers are configured.
 */
export async function discoverBobRouting(
  token: string,
  baseUrl: string,
  customHeaders?: Record<string, string> | null,
  fetchImpl: typeof fetch = fetch,
): Promise<BobRouting> {
  const configured = configuredRouting(customHeaders);
  if (configured.instanceId && configured.teamId) return configured;
  const key = createHash('sha256').update(`${bobOrigin(baseUrl)}|${token}`).digest('hex');
  const cached = routingCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return {
      instanceId: configured.instanceId ?? cached.routing?.instanceId,
      teamId: configured.teamId ?? cached.routing?.teamId,
    };
  }
  let routing: BobRouting | undefined;
  let expiresAt = Date.now() + BOB_ROUTING_FAILURE_TTL_MS;
  try {
    const headers = bobRequestHeaders(token, customHeaders, configured);
    headers.Accept = 'application/json';
    const response = await fetchImpl(`${bobOrigin(baseUrl)}/admin/v1/profile`, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(5_000),
    });
    if (response.ok) {
      const payload = asRecord(await response.json());
      const instances = Array.isArray(payload?.instances) ? payload.instances : [];
      for (const entry of instances) {
        const instance = asRecord(entry);
        if (!instance) continue;
        const instanceId = asTrimmedString(instance.instance_id);
        const teams = Array.isArray(instance.teams) ? instance.teams : [];
        const teamId = asTrimmedString(asRecord(teams[0])?.id);
        if (instanceId || teamId) {
          routing = { instanceId, teamId };
          expiresAt = Date.now() + BOB_ROUTING_TTL_MS;
          break;
        }
      }
    } else {
      await response.arrayBuffer().catch(() => undefined);
    }
  } catch {
    // Best effort: inference still uses configured headers if any.
  }
  routingCache.set(key, { expiresAt, routing });
  return {
    instanceId: configured.instanceId ?? routing?.instanceId,
    teamId: configured.teamId ?? routing?.teamId,
  };
}

/**
 * Build IBM Bob request headers. API keys use `Authorization: Apikey <key>`;
 * a JWT-shaped token (SSO) uses Bearer. Routing headers come from env first,
 * then provider config headers, then a discovered profile lookup.
 */
export function bobRequestHeaders(
  token: string,
  customHeaders?: Record<string, string> | null,
  routing?: BobRouting,
): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'User-Agent': BOB_USER_AGENT,
    ...(customHeaders ?? {}),
    Authorization: `${looksLikeJwt(token) ? 'Bearer' : 'Apikey'} ${token}`,
  };
  delete headers['x-api-key'];
  delete headers['X-Api-Key'];
  const instanceId =
    envHeader('BOB_INSTANCE_ID', 'IBM_BOB_INSTANCE_ID') ??
    headerValue(headers, 'x-instance-id') ??
    routing?.instanceId;
  const teamId =
    envHeader('BOB_TEAM_ID', 'IBM_BOB_TEAM_ID') ??
    headerValue(headers, 'x-team-id') ??
    routing?.teamId;
  if (instanceId) headers['x-instance-id'] = instanceId;
  if (teamId) headers['x-team-id'] = teamId;
  return headers;
}

/** Verification headers, including discovered routing when env/config omit it. */
export async function bobVerificationHeaders(
  token: string,
  baseUrl: string,
  customHeaders?: Record<string, string> | null,
): Promise<Record<string, string>> {
  const routing = await discoverBobRouting(token, baseUrl, customHeaders);
  return bobRequestHeaders(token, customHeaders, routing);
}

function priceLabel(inputPerM: number, outputPerM: number): string {
  if (inputPerM === 0 && outputPerM === 0) return 'Free';
  const format = (value: number): string => {
    const fixed = value.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
    return `$${fixed || '0'}`;
  };
  return `${format(inputPerM)} in / ${format(outputPerM)} out per 1M`;
}

export class BobProvider extends OpenAIProvider {
  /** Catalog facts that Bob published, so upstream metadata cannot replace them. */
  private readonly catalogFacts = new Map<string, Partial<ModelDef>>();

  constructor(config: ProviderConfig) {
    super(config, 'bob', config.baseUrl?.trim() || BOB_BASE_URL);
  }

  private token(): string | undefined {
    return asTrimmedString(this.config.apiKey) ?? asTrimmedString(this.config.authToken);
  }

  private bobBaseUrl(): string {
    return (this.baseUrl ?? this.config.baseUrl ?? BOB_BASE_URL).replace(/\/+$/, '');
  }

  override isAvailable(): boolean {
    return !this.config.disabled && Boolean(this.token());
  }

  protected override modelDiscoveryAuthenticationAction(): string {
    return 'IBM Bob rejected the API key. Create an Inference key at https://bob.ibm.com/, or set BOB_TEAM_ID for a General key.';
  }

  /**
   * The OpenAI SDK always sends a Bearer token and expects `/models`. Bob uses
   * `Authorization: Apikey`, may need instance/team routing headers, and fronts
   * its API with Cloudflare (which rejects bare CLI user agents). Rewrite at
   * the fetch boundary so every SDK attempt and every catalog probe carries
   * the right headers.
   */
  protected override requestFetch(): typeof fetch {
    const base = super.requestFetch();
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const token = this.token();
      if (!token) return base(input, init);
      const routing = await discoverBobRouting(token, this.bobBaseUrl(), this.config.headers);
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      headers.delete('authorization');
      for (const [name, value] of Object.entries(bobRequestHeaders(token, this.config.headers, routing))) {
        headers.set(name, value);
      }
      return base(input, { ...init, headers });
    }) as typeof fetch;
  }

  /** Bob's catalog is LiteLLM `/model/info`, not OpenAI `/models`. */
  protected override async listRemoteModels(): Promise<AsyncIterable<unknown> | Iterable<unknown>> {
    const token = this.token();
    if (!token) throw new Error('IBM Bob API key is missing.');
    const routing = await discoverBobRouting(token, this.bobBaseUrl(), this.config.headers);
    const response = await this.requestFetch()(`${this.bobBaseUrl()}/model/info`, {
      method: 'GET',
      headers: bobRequestHeaders(token, this.config.headers, routing),
    });
    if (!response.ok) {
      const error = new Error(`IBM Bob model catalog returned HTTP ${response.status}`) as Error & {
        status?: number;
      };
      error.status = response.status;
      throw error;
    }
    const payload = (await response.json()) as unknown;
    const body = asRecord(payload);
    const rows = Array.isArray(body?.data) ? body.data : [];
    const normalized: unknown[] = [];
    for (const entry of rows.slice(0, 1000)) {
      const row = asRecord(entry);
      if (!row) continue;
      const modelName = asTrimmedString(row.model_name) ?? asTrimmedString(row.id);
      const info = asRecord(row.model_info);
      if (!modelName || !info) continue;
      normalized.push({
        ...row,
        id: modelName,
        model_name: modelName,
        model_info: info,
      });
    }
    if (normalized.length === 0) {
      throw new Error('IBM Bob model catalog returned no model entries.');
    }
    return normalized;
  }

  /** Only exposed rows are selectable; unexposed or malformed rows are hidden. */
  protected override isChatModelCandidate(raw: unknown, id: string): boolean {
    const row = asRecord(raw);
    const info = asRecord(row?.model_info);
    if (!info) return false;
    if (info.exposed !== undefined) {
      if (typeof info.exposed !== 'boolean' || !info.exposed) return false;
    }
    return super.isChatModelCandidate(raw, id);
  }

  protected override enrichDiscoveredModel(raw: unknown, def: ModelDef): ModelDef {
    const row = asRecord(raw);
    const info = asRecord(row?.model_info);
    if (!info) return def;
    const id = def.apiModelId ?? def.id;
    const facts: Partial<ModelDef> = {};

    const name =
      asTrimmedString(info.display_name) ?? asTrimmedString(info.name) ?? BOB_MODEL_LABELS[id];
    if (name && name !== def.name) facts.name = name;

    const context = asPositiveInt(info.max_input_tokens);
    if (context !== undefined) {
      facts.contextWindow = context;
      facts.contextVerified = true;
    }

    const maxOutput =
      asPositiveInt(info.max_output_tokens) ?? asPositiveInt(info.max_tokens);
    if (maxOutput !== undefined) facts.maxOutputTokens = maxOutput;

    const visionFlag = firstBoolean(info.supports_vision);
    if (visionFlag !== undefined) {
      facts.vision = visionFlag;
      facts.supportsAttachments = visionFlag;
    }

    const toolFlag = firstBoolean(
      info.supports_tools,
      info.supports_function_calling,
      info.supports_function_calling_tools,
    );
    if (toolFlag !== undefined) facts.functionCall = toolFlag;

    const reportedReasoning = firstBoolean(
      info.supports_reasoning,
      info.supports_reasoning_effort,
      info.supports_thinking,
    );
    if (reportedReasoning === true) {
      facts.canReason = true;
      facts.reasoningLevels = [...REASONING_LEVELS];
    } else if (reportedReasoning !== false && OBSERVED_REASONING_ROUTES.has(id)) {
      // Observed empirically; the catalog publishes no reasoning flags.
      facts.canReason = true;
      facts.reasoningLevels = [...REASONING_LEVELS];
    } else if (reportedReasoning === false) {
      facts.canReason = false;
    }

    const routeBobcoins = BOB_ROUTE_BOBCOINS[id] ?? DEFAULT_BOBCOINS_PER_MILLION;
    const fallbackUsdPerM = routeBobcoins * BOBCOIN_USD;
    const catalogInput = asNonNegativeNumber(info.input_cost_per_token);
    const catalogOutput = asNonNegativeNumber(info.output_cost_per_token);
    const catalogCacheRead = asNonNegativeNumber(
      info.cache_read_input_token_cost ?? info.input_cost_per_token_cache_read,
    );
    const catalogCacheWrite = asNonNegativeNumber(
      info.cache_creation_input_token_cost ?? info.input_cost_per_token_cache_write,
    );
    const inputPerM =
      catalogInput !== undefined && catalogInput > 0
        ? catalogInput * 1_000_000
        : fallbackUsdPerM;
    const outputPerM =
      catalogOutput !== undefined && catalogOutput > 0
        ? catalogOutput * 1_000_000
        : fallbackUsdPerM;
    const cacheReadPerM =
      catalogCacheRead !== undefined && catalogCacheRead > 0
        ? catalogCacheRead * 1_000_000
        : inputPerM;
    const cacheWritePerM =
      catalogCacheWrite !== undefined && catalogCacheWrite > 0
        ? catalogCacheWrite * 1_000_000
        : inputPerM;

    facts.costPerMInputTokens = inputPerM;
    facts.costPerMOutputTokens = outputPerM;
    facts.costPerMInputCached = cacheReadPerM;
    facts.costPerMOutputCached = cacheWritePerM;
    facts.creditsLabel = priceLabel(inputPerM, outputPerM);
    recordProviderModelPricing('bob', id, {
      pricing: {
        prompt: inputPerM / 1_000_000,
        completion: outputPerM / 1_000_000,
        input_cache_read: cacheReadPerM / 1_000_000,
        input_cache_write: cacheWritePerM / 1_000_000,
      },
    });

    if (Object.keys(facts).length > 0) this.catalogFacts.set(id, facts);
    return { ...def, ...facts };
  }

  protected override finalizeDiscoveredCatalog(models: ModelDef[]): ModelDef[] {
    return models.map((model) => {
      const facts = this.catalogFacts.get(model.apiModelId ?? model.id);
      return facts ? { ...model, ...facts } : model;
    });
  }

  /**
   * Bob rejects the OpenAI-only extension fields and expects `max_tokens`.
   * Keep the request body on Bob's Chat Completions contract.
   */
  protected override decorateRequestParams(params: Record<string, unknown>): void {
    const maxCompletion = params.max_completion_tokens;
    if (typeof maxCompletion === 'number') {
      params.max_tokens = maxCompletion;
      delete params.max_completion_tokens;
    }
    // Bob rejects `reasoning_effort` requests when max_tokens is at or below
    // its thinking budget (`max_tokens must be greater than
    // thinking.budget_tokens`). Keep a floor large enough for the budget; it
    // is only a cap, so short answers still cost the same.
    if (params.reasoning_effort !== undefined && params.reasoning_effort !== null) {
      const current = typeof params.max_tokens === 'number' ? params.max_tokens : 0;
      params.max_tokens = Math.max(current, 16_000);
    }
    delete params.store;
    delete params.prompt_cache_key;
    delete params.prompt_cache_options;
    if (Array.isArray(params.tools)) {
      for (const tool of params.tools) {
        const fn = asRecord(asRecord(tool)?.function);
        if (fn) delete fn.strict;
      }
    }
  }
}
