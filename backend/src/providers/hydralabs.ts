/**
 * HydraLabs (https://www.hydralabs.ai) — multi-model OpenAI-compatible
 * gateway on one workspace API key (`HYDRALABS_API_KEY`).
 *
 * Wire facts from the developer docs (`/docs/api-quickstart`,
 * `/docs/api-reference/models`, `/docs/api-reference/chat-completions`):
 *
 *   - Inference and catalog live at `https://inference.hydralabs.ai/v1`.
 *     `GET /v1/models` requires `Authorization: Bearer <key>` and lists only
 *     the models enabled for that key.
 *   - Each catalog row publishes `protocols`, `response_modes`,
 *     `inputModalities`/`input_modalities`, `outputModalities`/
 *     `output_modalities`, `context`/`context_length`, `maxInputTokens`/
 *     `max_input_tokens`, `maxOutputTokens`/`max_output_tokens`, plus the
 *     model's reasoning metadata. A null limit is unpublished, not unlimited.
 *   - `POST /v1/chat/completions` takes a fresh `Idempotency-Key` UUID per
 *     distinct inference request and documents `reasoning_effort` with
 *     model-specific values. Standard client aliases map minimal → low,
 *     medium → high, xhigh → max where the catalog names those native levels.
 *   - Chat Completions streams `reasoning_content` on deltas and assistant
 *     messages. HydraLabs asks clients to replay that reasoning with the
 *     assistant/tool-call history.
 *   - No key-based balance endpoint is documented. Workspace credits live in
 *     the platform billing view, so no balance probe is invented here.
 */

import { randomUUID } from 'node:crypto';
import type OpenAI from 'openai';
import type { ModelDef, ProviderConfig } from '@koryphaios/shared';
import { recordProviderModelPricing } from '../pricing';
import { OpenAIProvider } from './openai';
import type { StreamRequest } from './types';

/** HydraLabs' OpenAI-compatible inference and model catalog surface. */
export const HYDRALABS_BASE_URL = 'https://inference.hydralabs.ai/v1';

/** Standard-client effort aliases documented for HydraLabs' native levels. */
const REASONING_ALIASES: Readonly<Record<string, string>> = {
  minimal: 'low',
  medium: 'high',
  xhigh: 'max',
};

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

function firstPositive(...values: unknown[]): number | undefined {
  for (const value of values) {
    const parsed = asPositiveInt(value);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function firstNonNegative(...values: unknown[]): number | undefined {
  for (const value of values) {
    const parsed = asNonNegativeNumber(value);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    const parsed = asTrimmedString(value);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function asLowerStrings(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim().toLowerCase());
  return items.length ? [...new Set(items)] : undefined;
}

function firstLowerStrings(...values: unknown[]): string[] | undefined {
  for (const value of values) {
    const parsed = asLowerStrings(value);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function asEffortList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .map((item) => {
      if (typeof item === 'string') return item.trim().toLowerCase();
      const record = asRecord(item);
      const candidate = record?.effort ?? record?.value ?? record?.id ?? record?.level;
      return typeof candidate === 'string' ? candidate.trim().toLowerCase() : '';
    })
    .filter((item) => item.length > 0);
  return items.length ? [...new Set(items)] : undefined;
}

function firstEffortList(...values: unknown[]): string[] | undefined {
  for (const value of values) {
    const parsed = asEffortList(value);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function firstBoolean(...values: unknown[]): boolean | undefined {
  for (const value of values) {
    if (typeof value === 'boolean') return value;
  }
  return undefined;
}

function parseToolSupport(row: Record<string, unknown>): boolean | undefined {
  const candidates = [
    row.supports_tools,
    row.supportsTools,
    row.supports_function_calling,
    row.supportsFunctionCalling,
    row.function_calling,
    row.functionCalling,
    row.tool_call,
    row.toolCall,
    row.tools,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'boolean') return candidate;
    if (Array.isArray(candidate)) return candidate.length > 0;
    if (candidate && typeof candidate === 'object') return true;
  }
  return undefined;
}

function headerValue(error: unknown, name: string): string | undefined {
  const record = asRecord(error);
  const response = asRecord(record?.response);
  const headers = record?.headers ?? response?.headers;
  if (!headers) return undefined;
  const getter = (headers as { get?: unknown }).get;
  if (typeof getter === 'function') {
    const value = (getter as (key: string) => unknown).call(headers, name);
    return typeof value === 'string' ? value : undefined;
  }
  const direct = asRecord(headers)?.[name] ?? asRecord(headers)?.[name.toLowerCase()];
  return typeof direct === 'string' ? direct : undefined;
}

function priceLabel(
  inputPerM: number | undefined,
  outputPerM: number | undefined,
): string | undefined {
  if (inputPerM === undefined && outputPerM === undefined) return undefined;
  if (inputPerM === 0 && outputPerM === 0) return 'Free';
  const format = (value: number): string => {
    const fixed = value.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
    return `$${fixed || '0'}`;
  };
  const parts: string[] = [];
  if (inputPerM !== undefined) parts.push(`${format(inputPerM)} in`);
  if (outputPerM !== undefined) parts.push(`${format(outputPerM)} out`);
  return `${parts.join(' / ')} per 1M`;
}

export class HydraLabsProvider extends OpenAIProvider {
  /** Catalog facts that the gateway published, so upstream metadata cannot replace them. */
  private readonly catalogFacts = new Map<string, Partial<ModelDef>>();

  constructor(config: ProviderConfig) {
    super(config, 'hydralabs', config.baseUrl || HYDRALABS_BASE_URL);
  }

  override isAvailable(): boolean {
    return !this.config.disabled && !!(this.config.apiKey || this.config.authToken);
  }

  /**
   * HydraLabs requires a fresh `Idempotency-Key` UUID on each inference POST.
   * The OpenAI SDK owns request construction, so the header is added at the
   * fetch boundary, where every actual attempt gets its own UUID.
   */
  protected override requestFetch(): typeof fetch {
    const base = super.requestFetch();
    return ((input: RequestInfo | URL, init?: RequestInit) => {
      const method = (
        init?.method ??
        (input instanceof Request ? input.method : 'GET')
      ).toUpperCase();
      if (method !== 'POST') return base(input, init);
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      if (!headers.has('Idempotency-Key')) headers.set('Idempotency-Key', randomUUID());
      return base(input, { ...init, headers });
    }) as typeof fetch;
  }

  /** HydraLabs' docs say to disable automatic SDK inference retries. */
  protected override sdkMaxRetries(): number {
    return 0;
  }

  /** The catalog's own protocols and response modes decide what can chat. */
  protected override isChatModelCandidate(raw: unknown, id: string): boolean {
    const row = asRecord(raw);
    if (row) {
      if (Array.isArray(row.protocols)) {
        const protocols = asLowerStrings(row.protocols) ?? [];
        if (!protocols.includes('chat')) return false;
      }
      const modes = asRecord(row.response_modes) ?? asRecord(row.responseModes);
      if (modes && Object.prototype.hasOwnProperty.call(modes, 'chat')) {
        const chatModes = asLowerStrings(modes.chat) ?? [];
        // Koryphaios always requests Chat Completions with stream: true.
        if (!chatModes.includes('streaming')) return false;
      }
      const outputs = firstLowerStrings(row.outputModalities, row.output_modalities);
      if (outputs && !outputs.includes('text')) return false;
      const availability = firstString(row.availability, row.status);
      if (availability && /^(maintenance|unavailable|disabled|retired|offline)$/i.test(availability)) {
        return false;
      }
    }
    return super.isChatModelCandidate(raw, id);
  }

  protected override enrichDiscoveredModel(raw: unknown, def: ModelDef): ModelDef {
    const row = asRecord(raw);
    if (!row) return def;
    const id = def.apiModelId ?? def.id;
    const facts: Partial<ModelDef> = {};

    const name = firstString(row.name, row.display_name, row.label);
    if (name && name !== def.name) facts.name = name;

    const context = firstPositive(
      row.context,
      row.context_length,
      row.contextLength,
      row.context_window,
      row.contextWindow,
      row.max_context_length,
      row.maxContextLength,
      row.max_input_tokens,
      row.maxInputTokens,
    );
    if (context !== undefined) {
      facts.contextWindow = context;
      facts.contextVerified = true;
    }

    const maxOutput = firstPositive(
      row.maxOutputTokens,
      row.max_output_tokens,
      row.max_completion_tokens,
      row.maxCompletionTokens,
      row.maxOutput,
      row.max_output,
    );
    if (maxOutput !== undefined) facts.maxOutputTokens = maxOutput;

    const inputs = firstLowerStrings(row.inputModalities, row.input_modalities);
    if (inputs) {
      const vision = inputs.includes('image');
      facts.vision = vision;
      facts.supportsAttachments = vision;
    }

    const outputs = firstLowerStrings(row.outputModalities, row.output_modalities);
    if (outputs) facts.outputModalities = outputs;

    const tools = parseToolSupport(row);
    if (tools !== undefined) facts.functionCall = tools;

    const reasoningRecord = asRecord(row.reasoning);
    const reasoningFlag = firstBoolean(
      row.supports_reasoning,
      row.supportsReasoning,
      row.canReason,
      row.can_reason,
      typeof row.reasoning === 'boolean' ? row.reasoning : undefined,
      reasoningRecord?.supported,
      reasoningRecord?.enabled,
    );
    const efforts = firstEffortList(
      row.supported_reasoning_efforts,
      row.supportedReasoningEfforts,
      row.reasoning_efforts,
      row.reasoningEfforts,
      row.reasoning_levels,
      row.reasoningLevels,
      row.supported_efforts,
      row.supportedEfforts,
      row.efforts,
      reasoningRecord?.supported_efforts,
      reasoningRecord?.supportedEfforts,
      reasoningRecord?.reasoning_efforts,
      reasoningRecord?.reasoningEfforts,
      reasoningRecord?.efforts,
      reasoningRecord?.levels,
    );
    if (efforts?.length) {
      facts.canReason = true;
      facts.reasoningLevels = efforts;
    } else if (reasoningFlag !== undefined) {
      facts.canReason = reasoningFlag;
    }

    if (row.deprecated === true) facts.deprecated = true;

    const pricing = asRecord(row.pricing);
    const inputPerM = firstNonNegative(
      pricing?.input_usd_per_1m,
      pricing?.input_per_million,
      row.input_usd_per_1m,
      row.input_per_million,
    );
    const outputPerM = firstNonNegative(
      pricing?.output_usd_per_1m,
      pricing?.output_per_million,
      row.output_usd_per_1m,
      row.output_per_million,
    );
    const cacheReadPerM = firstNonNegative(
      pricing?.cache_read_usd_per_1m,
      pricing?.cached_input_usd_per_1m,
      row.cache_read_usd_per_1m,
      row.cached_input_usd_per_1m,
    );
    const cacheWritePerM = firstNonNegative(
      pricing?.cache_write_usd_per_1m,
      row.cache_write_usd_per_1m,
    );
    if (inputPerM !== undefined) facts.costPerMInputTokens = inputPerM;
    if (outputPerM !== undefined) facts.costPerMOutputTokens = outputPerM;
    if (cacheReadPerM !== undefined) facts.costPerMInputCached = cacheReadPerM;
    if (cacheWritePerM !== undefined) facts.costPerMOutputCached = cacheWritePerM;
    const label = priceLabel(inputPerM, outputPerM);
    if (label) facts.creditsLabel = label;
    if (inputPerM !== undefined && outputPerM !== undefined) {
      recordProviderModelPricing('hydralabs', id, {
        pricing: {
          prompt: inputPerM / 1_000_000,
          completion: outputPerM / 1_000_000,
          ...(cacheReadPerM !== undefined ? { input_cache_read: cacheReadPerM / 1_000_000 } : {}),
          ...(cacheWritePerM !== undefined
            ? { input_cache_write: cacheWritePerM / 1_000_000 }
            : {}),
        },
      });
    }

    if (Object.keys(facts).length > 0) this.catalogFacts.set(id, facts);
    return {
      ...def,
      ...facts,
      // The generic row may seed zero costs; only a published rate is shown.
      ...(inputPerM === undefined && outputPerM === undefined
        ? {
            costPerMInputTokens: undefined,
            costPerMOutputTokens: undefined,
            costPerMInputCached: undefined,
            costPerMOutputCached: undefined,
            creditsLabel: undefined,
          }
        : {}),
    };
  }

  protected override finalizeDiscoveredCatalog(models: ModelDef[]): ModelDef[] {
    return models.map((model) => {
      const facts = this.catalogFacts.get(model.apiModelId ?? model.id);
      return facts ? { ...model, ...facts } : model;
    });
  }

  /**
   * HydraLabs documents `reasoning_effort` with model-specific levels and the
   * standard aliases minimal → low, medium → high, xhigh → max. Send only a
   * level the catalog named when it publishes a ladder; omit when unsupported.
   */
  protected override applyReasoningControls(
    params: Record<string, unknown>,
    options: { canReason: boolean; effort: string | undefined; modelDef?: ModelDef },
  ): void {
    const { canReason, effort, modelDef } = options;
    if (!canReason || !effort) return;
    const requested = effort.toLowerCase();
    const levels = (modelDef?.reasoningLevels ?? []).map((level) => level.toLowerCase());
    if (levels.length > 0) {
      if (levels.includes(requested)) {
        params.reasoning_effort = requested;
        return;
      }
      const mapped = REASONING_ALIASES[requested];
      if (mapped && levels.includes(mapped)) {
        params.reasoning_effort = mapped;
        return;
      }
      return;
    }
    // Without a published ladder, `none` is omitted (thinking stays enabled).
    if (requested === 'none') return;
    params.reasoning_effort = requested;
  }

  /** Replay assistant reasoning content with the conversation history. */
  protected override convertMessages(
    request: StreamRequest,
  ): OpenAI.ChatCompletionMessageParam[] {
    const messages = super.convertMessages(request);
    const reasoning = request.messages
      .filter((message) => message.role === 'assistant')
      .map((message) => message.reasoningContent?.trim());
    if (!reasoning.some(Boolean)) return messages;
    let assistantIndex = 0;
    return messages.map((message) => {
      if (message.role !== 'assistant') return message;
      const content = reasoning[assistantIndex++];
      return content
        ? ({ ...message, reasoning_content: content } as OpenAI.ChatCompletionMessageParam)
        : message;
    });
  }

  /**
   * HydraLabs' docs say to disable automatic inference retries and respect
   * `x-should-retry: false`; only a 429 (rate limit, not an admitted paid
   * attempt) is retried here.
   */
  protected override streamRetryOverrides(): { shouldRetry: (error: unknown) => boolean } {
    return {
      shouldRetry: (error: unknown) => {
        const record = asRecord(error);
        const status =
          typeof record?.status === 'number'
            ? record.status
            : typeof record?.statusCode === 'number'
              ? record.statusCode
              : undefined;
        if (status !== 429) return false;
        return headerValue(error, 'x-should-retry')?.trim().toLowerCase() !== 'false';
      },
    };
  }
}
