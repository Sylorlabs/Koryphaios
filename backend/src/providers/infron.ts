/**
 * Infron (https://infron.ai) — multi-model OpenAI-compatible gateway on one key.
 *
 * Wire facts, from Infron's API docs and live probes on 2026-11-30:
 *
 *   - Inference and catalog live at `https://llm.onerouter.pro/v1` (the
 *     documented base URL). `GET /models` rejects a bad key with 401.
 *   - The catalog mixes chat with image, video, audio, embedding and rerank
 *     rows; `category_type: "LLM"` marks the chat models. Each row carries the
 *     real context window, output limit, modalities and one entry per upstream
 *     endpoint with its service tier and USD-per-million prices.
 *   - Reasoning is one gateway control, `reasoning: { effort }`, which Infron
 *     translates per upstream. Its documented values are listed below.
 *   - The catalog does not say which models reason. The upstream lab's
 *     models.dev entry answers where it has one; for the rest, the tag on
 *     Infron's public marketplace API (`capability=reasoning`) does. The tag
 *     alone is not enough: it marks GPT-4o and GPT-4.1, whose lab says no.
 *   - Requests use the platform's `standard` tier unless
 *     `provider.service_tier` says otherwise, so a model with no standard
 *     endpoint must name its tier or it answers 404.
 *   - `usage: { include: true }` returns the charged USD as a top-level `cost`.
 *
 * Two catalog flags are deliberately not trusted when false:
 * `supports_function_calling` and `supports_vision` are false on models whose
 * own modalities and upstream contract say otherwise. Image input is read from
 * `input_modalities`.
 */

import type OpenAI from 'openai';
import type { ModelDef, ModelParameterKey, ProviderConfig } from '@koryphaios/shared';
import { buildModelParameters } from '@koryphaios/shared';
import { recordProviderModelPricing } from '../pricing';
import { providerLog } from '../logger';
import { OpenAIProvider } from './openai';
import { getModelsDevLabFacts, warmModelsDevCache } from './models-dev';
import { USAGE_LIMIT_TEXT } from './provider-diagnostics';
import type { StreamRequest } from './types';

export const INFRON_API_BASE_URL = 'https://llm.onerouter.pro/v1';

/** Public, unauthenticated marketplace listing. No credential is ever sent. */
export const INFRON_MARKETPLACE_URL = 'https://infron.ai/api/market/all/models';

/** The values Infron's `reasoning.effort` documents, lightest first. */
export const INFRON_REASONING_EFFORTS: readonly string[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
];

/** The tunable keys Infron documents for Chat Completions. */
const INFRON_PARAMETERS: readonly ModelParameterKey[] = [
  'temperature',
  'top_p',
  'frequency_penalty',
  'presence_penalty',
  'max_tokens',
  'seed',
];
const INFRON_FORWARDED_PARAMETERS: ReadonlySet<ModelParameterKey> = new Set(INFRON_PARAMETERS);

const REASONING_TAG_TTL_MS = 6 * 60 * 60_000;
const REASONING_TAG_FAILURE_TTL_MS = 10 * 60_000;
const REASONING_TAG_TIMEOUT_MS = 12_000;
const REASONING_TAG_PAGE_SIZE = 100;
const REASONING_TAG_MAX_PAGES = 10;
const MAX_REMEMBERED_SIGNATURES = 500;

let reasoningTags: ReadonlySet<string> = new Set();
let reasoningTagsExpireAt = 0;
let reasoningTagsInFlight: Promise<void> | null = null;

/** Test-only: drop the process-wide marketplace cache. */
export function __resetInfronReasoningTagsForTesting(): void {
  reasoningTags = new Set();
  reasoningTagsExpireAt = 0;
  reasoningTagsInFlight = null;
}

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

function asPrice(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function lowerStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim().toLowerCase()),
    ),
  ];
}

async function fetchReasoningTagPage(
  page: number,
  signal: AbortSignal,
): Promise<{ ids: string[]; total: number }> {
  const url = `${INFRON_MARKETPLACE_URL}?capability=reasoning&page=${page}&page_size=${REASONING_TAG_PAGE_SIZE}`;
  const response = await fetch(url, { signal, headers: { 'User-Agent': 'Koryphaios/1.0' } });
  if (!response.ok) throw new Error(`Infron marketplace answered ${response.status}`);
  const body = asRecord(await response.json());
  if (!body || !Array.isArray(body.data)) throw new Error('Infron marketplace sent no model list');
  const ids = body.data
    .map((row) => asTrimmedString(asRecord(row)?.model_id_str))
    .filter((id): id is string => !!id);
  return { ids, total: asPositiveInt(body.total) ?? ids.length };
}

/**
 * Refresh the set of model ids Infron tags as reasoning. Single-flight and
 * never throws: a marketplace outage keeps the last good set, and the picker
 * still has the upstream labs' own metadata to go on.
 */
function refreshReasoningTags(): Promise<void> {
  if (reasoningTagsInFlight) return reasoningTagsInFlight;
  if (Date.now() < reasoningTagsExpireAt) return Promise.resolve();
  reasoningTagsInFlight = (async () => {
    try {
      const signal = AbortSignal.timeout(REASONING_TAG_TIMEOUT_MS);
      const first = await fetchReasoningTagPage(1, signal);
      const pages = Math.min(
        REASONING_TAG_MAX_PAGES,
        Math.ceil(first.total / REASONING_TAG_PAGE_SIZE),
      );
      const rest = await Promise.all(
        Array.from({ length: Math.max(0, pages - 1) }, (_, index) =>
          fetchReasoningTagPage(index + 2, signal),
        ),
      );
      reasoningTags = new Set([first, ...rest].flatMap((page) => page.ids));
      reasoningTagsExpireAt = Date.now() + REASONING_TAG_TTL_MS;
    } catch (err) {
      reasoningTagsExpireAt = Date.now() + REASONING_TAG_FAILURE_TTL_MS;
      providerLog.debug(
        { provider: 'infron', err: err instanceof Error ? err.message : String(err) },
        'Infron reasoning tags unavailable',
      );
    } finally {
      reasoningTagsInFlight = null;
    }
  })();
  return reasoningTagsInFlight;
}

interface InfronRate {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

/** Cheapest published endpoint of one service tier. */
function cheapestRate(endpoints: Record<string, unknown>[], tier: string): InfronRate | undefined {
  let best: InfronRate | undefined;
  for (const endpoint of endpoints) {
    if (endpoint.service_tier !== tier) continue;
    const input = asPrice(endpoint.prompt_price);
    const output = asPrice(endpoint.completion_price);
    if (input === undefined || output === undefined) continue;
    if (best && (best.input < input || (best.input === input && best.output <= output))) continue;
    const cacheRead = asPrice(endpoint.cache_read_price);
    const cacheWrite = asPrice(endpoint.cache_write_price);
    best = {
      input,
      output,
      ...(cacheRead !== undefined ? { cacheRead } : {}),
      ...(cacheWrite !== undefined ? { cacheWrite } : {}),
    };
  }
  return best;
}

/** The tier a request must name, or undefined when the platform default works. */
function requiredTier(tiers: ReadonlySet<string>): 'flex' | 'priority' | undefined {
  if (tiers.size === 0 || tiers.has('standard')) return undefined;
  if (tiers.has('flex')) return 'flex';
  return tiers.has('priority') ? 'priority' : undefined;
}

function isInfronBalanceError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return USAGE_LIMIT_TEXT.test(message);
}

export class InfronProvider extends OpenAIProvider {
  /** What the catalog itself stated, so third-party metadata cannot replace it. */
  private readonly catalogFacts = new Map<string, Partial<ModelDef>>();
  /** Models with no `standard` endpoint, and the tier that does serve them. */
  private readonly requiredTiers = new Map<string, 'flex' | 'priority'>();
  /** Gemini-style `thought_signature` values, to be echoed with their calls. */
  private readonly thoughtSignatures = new Map<string, string>();

  constructor(config: ProviderConfig) {
    super(config, 'infron', config.baseUrl || INFRON_API_BASE_URL);
  }

  override isAvailable(): boolean {
    if (this.config.disabled || !(this.config.apiKey || this.config.authToken)) return false;
    return super.isAvailable();
  }

  override forwardedModelParameters(): ReadonlySet<ModelParameterKey> {
    return INFRON_FORWARDED_PARAMETERS;
  }

  protected override async prepareForModelDiscovery(): Promise<void> {
    await Promise.all([refreshReasoningTags(), warmModelsDevCache()]);
  }

  /** The catalog's own category decides; id keywords are not consulted. */
  protected override isChatModelCandidate(raw: unknown, _id: string): boolean {
    const row = asRecord(raw);
    if (!row || String(row.category_type).toLowerCase() !== 'llm') return false;
    if (row.is_display_only === true) return false;
    if (Array.isArray(row.providers) && row.providers.length === 0) return false;
    // Rows that only speak the Responses API cannot answer Chat Completions.
    const endpoints = lowerStrings(row.supported_endpoint_types);
    if (endpoints.length > 0 && !endpoints.includes('openai')) return false;
    const outputs = lowerStrings(row.output_modalities);
    return outputs.length === 0 || outputs.includes('text');
  }

  /**
   * Deliberately does not call `super`: the generic enrichment reads
   * `max_input_tokens` and name fields differently, and every fact Infron
   * publishes is mapped explicitly here.
   */
  protected override enrichDiscoveredModel(raw: unknown, def: ModelDef): ModelDef {
    const row = asRecord(raw);
    if (!row) return def;
    const id = def.apiModelId ?? def.id;
    const facts: Partial<ModelDef> = {};

    const name = asTrimmedString(row.display_name);
    if (name) facts.name = name;

    const context = asPositiveInt(row.context_length);
    if (context !== undefined) {
      facts.contextWindow = context;
      facts.contextVerified = true;
    }
    const maxOutput = asPositiveInt(row.max_output_tokens);
    if (maxOutput !== undefined) facts.maxOutputTokens = maxOutput;

    const inputs = lowerStrings(row.input_modalities);
    if (inputs.length > 0) {
      facts.vision = inputs.includes('image');
      facts.supportsAttachments = facts.vision;
    }
    const outputs = lowerStrings(row.output_modalities);
    if (outputs.length > 0) facts.outputModalities = outputs;
    if (row.supports_function_calling === true) facts.functionCall = true;
    if (row.deprecated === true) facts.deprecated = true;

    const endpoints = (Array.isArray(row.providers) ? row.providers : [])
      .map(asRecord)
      .filter((endpoint): endpoint is Record<string, unknown> => !!endpoint);
    const tiers = new Set(
      endpoints
        .map((endpoint) => asTrimmedString(endpoint.service_tier))
        .filter((tier): tier is string => !!tier),
    );
    const mustName = requiredTier(tiers);
    if (mustName) this.requiredTiers.set(id, mustName);
    else this.requiredTiers.delete(id);

    const rate = cheapestRate(endpoints, mustName ?? 'standard');
    if (rate) {
      recordProviderModelPricing('infron', id, {
        pricing: {
          prompt: rate.input / 1_000_000,
          completion: rate.output / 1_000_000,
          ...(rate.cacheRead !== undefined ? { input_cache_read: rate.cacheRead / 1_000_000 } : {}),
          ...(rate.cacheWrite !== undefined
            ? { input_cache_write: rate.cacheWrite / 1_000_000 }
            : {}),
        },
      });
    }

    const priority = tiers.has('standard') ? cheapestRate(endpoints, 'priority') : undefined;

    this.catalogFacts.set(id, facts);
    return {
      ...def,
      ...facts,
      // The generic row seeds zero prices; only a published rate may show one.
      // A row priced by the catalog is no longer a generic placeholder, which
      // the picker and cost awareness would otherwise report as unpriced.
      isGeneric: !rate,
      costPerMInputTokens: rate?.input,
      costPerMOutputTokens: rate?.output,
      costPerMInputCached: rate?.cacheRead,
      costPerMOutputCached: rate?.cacheWrite,
      parameters: buildModelParameters(INFRON_PARAMETERS, null, maxOutput),
      ...(priority
        ? {
            speedTiers: [
              {
                id: 'priority',
                label: 'Priority',
                description: `Infron's priority tier, from $${priority.input} in / $${priority.output} out per 1M tokens. Does not fall back to standard.`,
              },
            ],
          }
        : {}),
    };
  }

  protected override finalizeDiscoveredCatalog(models: ModelDef[]): ModelDef[] {
    return models.map((model) => {
      const id = model.apiModelId ?? model.id;
      const next: ModelDef = { ...model, ...this.catalogFacts.get(id) };

      const lab = getModelsDevLabFacts(id);
      const reasons =
        !/-non-reasoning(?::|$)/i.test(id) &&
        (lab?.reasoning ?? (reasoningTags.has(id) || model.canReason === true));

      if (reasons) {
        // The lab's own ladder is the more precise one, limited to the values
        // Infron documents. Without at least two of those, offer Infron's.
        const labLevels = (model.reasoningLevels ?? []).filter((level) =>
          INFRON_REASONING_EFFORTS.includes(level),
        );
        next.canReason = true;
        next.reasoningLevels = labLevels.length > 1 ? labLevels : [...INFRON_REASONING_EFFORTS];
      } else {
        next.canReason = false;
        delete next.reasoningLevels;
      }

      if (lab?.temperature === false) {
        next.parameters = next.parameters?.filter(
          (parameter) => parameter.key !== 'temperature' && parameter.key !== 'top_p',
        );
      }
      // models.dev may have raised the output limit; the control follows ours.
      if (next.maxOutputTokens > 0) {
        next.parameters = next.parameters?.map((parameter) =>
          parameter.key === 'max_tokens' ? { ...parameter, max: next.maxOutputTokens } : parameter,
        );
      }
      return next;
    });
  }

  protected override applyReasoningControls(
    params: Record<string, unknown>,
    options: { canReason: boolean; effort: string | undefined; modelDef?: ModelDef },
  ): void {
    const { canReason, effort, modelDef } = options;
    if (!canReason || !effort) return;
    const offered = modelDef?.reasoningLevels ?? INFRON_REASONING_EFFORTS;
    if (offered.includes(effort)) params.reasoning = { effort };
  }

  protected override decorateRequestParams(
    params: Record<string, unknown>,
    request: StreamRequest,
    modelDef?: ModelDef,
  ): void {
    params.usage = { include: true };
    const id = modelDef?.apiModelId ?? request.model;
    const tier = request.speedTier === 'priority' ? 'priority' : this.requiredTiers.get(id);
    if (tier) params.provider = { service_tier: tier };
    // A harness-set temperature must not reach a model that rejects it.
    if (getModelsDevLabFacts(id)?.temperature === false) delete params.temperature;
  }

  protected override streamRetryOverrides(): { shouldRetry: (error: unknown) => boolean } {
    return {
      // Infron answers an unfunded free model with 429; waiting cannot fix it.
      shouldRetry: (error) => {
        if (isInfronBalanceError(error)) return false;
        const status = asRecord(error)?.status;
        return typeof status === 'number' && (status === 429 || (status >= 500 && status < 600));
      },
    };
  }

  protected override reportedCostFromChunk(chunk: unknown): number | undefined {
    const record = asRecord(chunk);
    return asPrice(asRecord(record?.usage)?.cost) ?? asPrice(record?.cost);
  }

  /** `reasoning_details` is Infron's documented streaming shape. */
  protected override extractReasoningDelta(delta: unknown): string | undefined {
    const plain = super.extractReasoningDelta(delta);
    if (plain) return plain;
    const details = asRecord(delta)?.reasoning_details;
    if (!Array.isArray(details)) return undefined;
    const text = details
      .map((detail) => {
        const entry = asRecord(detail);
        if (typeof entry?.text === 'string') return entry.text;
        return typeof entry?.summary === 'string' ? entry.summary : '';
      })
      .join('');
    return text || undefined;
  }

  // Infron's tool-calling guide asks callers to return model-specific fields
  // with the assistant turn; Gemini rejects a follow-up without this one.
  protected override observeToolCallDelta(
    toolCall: unknown,
    callId: string,
    request: StreamRequest,
  ): void {
    const signature = asTrimmedString(asRecord(toolCall)?.thought_signature);
    if (!signature || !callId) return;
    this.thoughtSignatures.set(`${request.sessionId ?? ''}:${callId}`, signature);
    if (this.thoughtSignatures.size > MAX_REMEMBERED_SIGNATURES) {
      const oldest = this.thoughtSignatures.keys().next().value;
      if (oldest !== undefined) this.thoughtSignatures.delete(oldest);
    }
  }

  protected override convertMessages(request: StreamRequest): OpenAI.ChatCompletionMessageParam[] {
    return super.convertMessages(request).map((message) => {
      if (message.role !== 'assistant' || !message.tool_calls?.length) return message;
      return {
        ...message,
        tool_calls: message.tool_calls.map((call) => {
          const signature = this.thoughtSignatures.get(`${request.sessionId ?? ''}:${call.id}`);
          return signature ? { ...call, thought_signature: signature } : call;
        }),
      };
    });
  }
}
