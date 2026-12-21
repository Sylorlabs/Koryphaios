/**
 * OrcaRouter (https://www.orcarouter.ai) — zero-markup OpenAI-compatible API
 * gateway on one `sk-orca-…` key.
 *
 * Wire facts from the official docs and live catalog reads on 2026-12-17:
 *
 *   - Inference and catalog live at `https://api.orcarouter.ai/v1`.
 *     `POST /chat/completions` is the Chat Completions path the base adapter
 *     drives. Auth is `Authorization: Bearer sk-orca-…`.
 *   - `GET /v1/models` is public (216 rows live) and rich: each chat row
 *     publishes context/output limits, input/output modalities,
 *     `supported_parameters`, `endpoint_capabilities` and USD per-token prices
 *     (`pricing.prompt` / `pricing.completion` plus per-million labels, cache
 *     read and optional tier tables). The catalog also contains image, video,
 *     speech, embedding and system-one rows, which must never reach the chat
 *     picker.
 *   - Free ids end in `-free` and carry only `pricing.request: "0.000000"`;
 *     the built-in `orcarouter/free` router never escapes to a paid model.
 *     Built-in routers (`orcarouter/free`, `pod`, `fusion*`) have no pricing
 *     block of their own.
 *   - The public `/api/pricing` catalog carries supplemental metadata for rows
 *     whose `/v1/models` entry is thin (notably the rotating `-free` models and
 *     some dated OpenAI snapshots). It is merged fill-only; the live
 *     `/v1/models` row always wins.
 *   - Reasoning is one unified `reasoning_effort` control (low / medium / high,
 *     with minimal / max on some models) translated per upstream, and the
 *     response streams `reasoning_content`. A row is reasoning-capable when
 *     its `supported_parameters` names a reasoning/thinking control; the
 *     default low/medium/high ladder is used only when models.dev does not
 *     already supply the lab's own ladder.
 *   - `X-OrcaRouter-Include-Cost: true` asks the gateway to add the billed
 *     `usage.cost_usd` to the final usage chunk; the adapter sends it on every
 *     POST and forwards the reported cost.
 *   - Billing: `GET /v1/tools/balance` returns `data.spendable_usd` and
 *     `data.wallet_usd`; the billing probe reads those explicit fields.
 *
 * No live OrcaRouter key was available in this environment, so catalog
 * discovery, pricing/meta merging and request construction are covered by
 * unit tests, while authenticated chat/streaming and balance reads were not
 * live-attested.
 */

import type { ModelDef, ProviderConfig } from '@koryphaios/shared';
import { recordProviderModelPricing } from '../pricing';
import { OpenAIProvider } from './openai';

/** OrcaRouter's OpenAI-compatible inference and catalog surface. */
export const ORCAROUTER_BASE_URL = 'https://api.orcarouter.ai/v1';

/** Public supplemental pricing/capability catalog host path. */
export const ORCAROUTER_PRICING_URL = 'https://api.orcarouter.ai/api/pricing';

/** The gateway's documented unified reasoning effort ladder. */
export const ORCAROUTER_REASONING_LEVELS = ['low', 'medium', 'high'] as const;

const REASONING_PARAMETERS = new Set([
  'reasoning',
  'reasoning_effort',
  'thinking',
  'enable_thinking',
  'thinking_budget',
  'reasoning_split',
  'include_reasoning',
]);

const ROUTER_LABELS: Readonly<Record<string, string>> = {
  'orcarouter/auto': 'OrcaRouter Auto',
  'orcarouter/free': 'OrcaRouter Free',
  'orcarouter/pod': 'OrcaRouter Pod',
  'orcarouter/fusion': 'OrcaRouter Fusion',
  'orcarouter/fusion-flash': 'OrcaRouter Fusion Flash',
  'orcarouter/fusion-mini': 'OrcaRouter Fusion Mini',
};

const SUPPLEMENTAL_CACHE_MS = 10 * 60_000;
const SUPPLEMENTAL_FAILURE_MS = 5 * 60_000;
const SUPPLEMENTAL_TIMEOUT_MS = 10_000;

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

function usdPerTokenToPerMillion(value: unknown): number | undefined {
  const perToken = asNonNegativeNumber(value);
  if (perToken === undefined) return undefined;
  return Math.round(perToken * 1_000_000 * 1e6) / 1e6;
}

function priceLabel(
  inputPerM: number | undefined,
  outputPerM: number | undefined,
): string | undefined {
  if (inputPerM === 0 && outputPerM === 0) return 'Free';
  if (inputPerM === undefined && outputPerM === undefined) return undefined;
  const format = (value: number): string => {
    const fixed = value.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
    return `$${fixed || '0'}`;
  };
  const parts: string[] = [];
  if (inputPerM !== undefined) parts.push(`${format(inputPerM)} in`);
  if (outputPerM !== undefined) parts.push(`${format(outputPerM)} out`);
  return `${parts.join(' / ')} per 1M`;
}

function supplementalCatalogUrl(baseUrl?: string): string {
  const raw = baseUrl?.trim();
  if (!raw) return ORCAROUTER_PRICING_URL;
  try {
    return `${new URL(raw).origin}/api/pricing`;
  } catch {
    return ORCAROUTER_PRICING_URL;
  }
}

export class OrcaRouterProvider extends OpenAIProvider {
  /** Gateway-published facts that later metadata fills must not replace. */
  private readonly catalogFacts = new Map<string, Partial<ModelDef>>();
  private supplementalRows = new Map<string, Record<string, unknown>>();
  private supplementalExpiresAt = 0;
  private supplementalInFlight: Promise<void> | null = null;

  constructor(config: ProviderConfig) {
    super(config, 'orcarouter', config.baseUrl?.trim() || ORCAROUTER_BASE_URL);
  }

  override isAvailable(): boolean {
    return !this.config.disabled && !!(this.config.apiKey || this.config.authToken);
  }

  protected override modelDiscoveryAuthenticationAction(): string {
    return 'OrcaRouter rejected the API key. Create or copy a key at https://www.orcarouter.ai/console (keys start with sk-orca-).';
  }

  /**
   * Fetch the public `/api/pricing` catalog once per discovery pass to fill
   * gaps in thin `/v1/models` rows. Best effort: a failure never blocks or
   * fails model discovery.
   */
  protected override async prepareForModelDiscovery(): Promise<void> {
    await this.loadSupplementalCatalog();
  }

  private loadSupplementalCatalog(): Promise<void> {
    if (Date.now() < this.supplementalExpiresAt) return Promise.resolve();
    if (this.supplementalInFlight) return this.supplementalInFlight;
    this.supplementalInFlight = (async () => {
      try {
        const response = await fetch(
          supplementalCatalogUrl(this.baseUrl ?? this.config.baseUrl),
          {
            method: 'GET',
            headers: { Accept: 'application/json', 'User-Agent': 'Koryphaios/1.0' },
            signal: AbortSignal.timeout(SUPPLEMENTAL_TIMEOUT_MS),
          },
        );
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const payload = asRecord(await response.json());
        const rows = Array.isArray(payload?.data) ? payload.data : [];
        const next = new Map<string, Record<string, unknown>>();
        for (const entry of rows) {
          const row = asRecord(entry);
          const id = asTrimmedString(row?.model_name) ?? asTrimmedString(row?.id);
          if (id && row) next.set(id, row);
        }
        if (next.size > 0) {
          this.supplementalRows = next;
          this.supplementalExpiresAt = Date.now() + SUPPLEMENTAL_CACHE_MS;
        } else {
          this.supplementalExpiresAt = Date.now() + SUPPLEMENTAL_FAILURE_MS;
        }
      } catch {
        this.supplementalExpiresAt = Date.now() + SUPPLEMENTAL_FAILURE_MS;
      } finally {
        this.supplementalInFlight = null;
      }
    })();
    return this.supplementalInFlight;
  }

  /**
   * OrcaRouter embeds the billed cost in `usage.cost_usd` when the request
   * opts in with `X-OrcaRouter-Include-Cost: true`. Add that header at the
   * fetch boundary so every SDK inference POST carries it.
   */
  protected override requestFetch(): typeof fetch {
    const base = super.requestFetch();
    return ((input: RequestInfo | URL, init?: RequestInit) => {
      const method = (
        init?.method ?? (input instanceof Request ? input.method : 'GET')
      ).toUpperCase();
      if (method !== 'POST') return base(input, init);
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      if (!headers.has('X-OrcaRouter-Include-Cost')) {
        headers.set('X-OrcaRouter-Include-Cost', 'true');
      }
      return base(input, { ...init, headers });
    }) as typeof fetch;
  }

  protected override reportedCostFromChunk(chunk: unknown): number | undefined {
    const usage = asRecord(asRecord(chunk)?.usage);
    const cost = asNonNegativeNumber(usage?.cost_usd);
    return cost ?? super.reportedCostFromChunk(chunk);
  }

  /** Only rows callable on Chat Completions are chat models. */
  protected override isChatModelCandidate(raw: unknown, id: string): boolean {
    const row = asRecord(raw);
    if (!row) return false;
    const capabilities = Array.isArray(row.endpoint_capabilities)
      ? lowerStrings(row.endpoint_capabilities)
      : undefined;
    if (capabilities) {
      if (!capabilities.includes('chat_completions')) return false;
    } else {
      // Built-in routers and a few economy rows omit endpoint_capabilities but
      // advertise the OpenAI surface. Rows with no OpenAI endpoint (such as the
      // internal codex-auto-review row) are not chat models for Kory.
      const endpoints = lowerStrings(row.supported_endpoint_types);
      if (!endpoints.includes('openai')) return false;
    }
    const architecture = asRecord(row.architecture);
    const outputs = lowerStrings(architecture?.output_modalities ?? row.output_modalities);
    if (outputs.length > 0 && !outputs.includes('text')) return false;
    return super.isChatModelCandidate(raw, id);
  }

  protected override enrichDiscoveredModel(raw: unknown, def: ModelDef): ModelDef {
    const id = def.apiModelId ?? def.id;
    const main = asRecord(raw) ?? {};
    const extra = this.supplementalRows.get(id) ?? {};

    const architecture = asRecord(main.architecture);
    const mergedRow: Record<string, unknown> = {
      ...extra,
      ...main,
      name:
        asTrimmedString(main.name) ??
        asTrimmedString(extra.display_name) ??
        asTrimmedString(extra.name),
      context_length:
        asPositiveInt(main.context_length) ?? asPositiveInt(extra.context_length),
      max_completion_tokens:
        asPositiveInt(main.max_completion_tokens) ??
        asPositiveInt(extra.max_completion_tokens),
      supported_parameters: Array.isArray(main.supported_parameters)
        ? main.supported_parameters
        : extra.supported_parameters,
    };
    if (
      !architecture &&
      (Array.isArray(extra.input_modalities) || Array.isArray(extra.output_modalities))
    ) {
      mergedRow.architecture = {
        input_modalities: extra.input_modalities,
        output_modalities: extra.output_modalities,
      };
    }

    let next = super.enrichDiscoveredModel(mergedRow, def);
    const facts: Partial<ModelDef> = {};

    const name =
      asTrimmedString(main.name) ??
      asTrimmedString(extra.display_name) ??
      ROUTER_LABELS[id];
    if (name && name !== next.name) {
      next = { ...next, name };
      facts.name = name;
    }

    const context = asPositiveInt(mergedRow.context_length);
    if (context !== undefined) {
      next = { ...next, contextWindow: context, contextVerified: true };
      facts.contextWindow = context;
      facts.contextVerified = true;
    }

    const topProvider = asRecord(main.top_provider);
    const maxOutput =
      asPositiveInt(mergedRow.max_completion_tokens) ??
      asPositiveInt(topProvider?.max_completion_tokens);
    if (maxOutput !== undefined) {
      next = { ...next, maxOutputTokens: maxOutput };
      facts.maxOutputTokens = maxOutput;
    }

    const inputs = lowerStrings(
      architecture?.input_modalities ??
        main.input_modalities ??
        extra.input_modalities,
    );
    if (inputs.length > 0) {
      const vision = inputs.includes('image');
      const acceptsAttachments = inputs.some((modality) =>
        ['image', 'file', 'audio', 'video'].includes(modality),
      );
      next = {
        ...next,
        vision,
        supportsAttachments: acceptsAttachments,
      };
      facts.vision = vision;
      facts.supportsAttachments = acceptsAttachments;
    }

    const outputs = lowerStrings(
      architecture?.output_modalities ??
        main.output_modalities ??
        extra.output_modalities,
    );
    if (outputs.length > 0) {
      next = { ...next, outputModalities: outputs };
      facts.outputModalities = outputs;
    }

    const supportedParams = lowerStrings(mergedRow.supported_parameters);
    if (supportedParams.includes('tools')) {
      next = { ...next, functionCall: true };
      facts.functionCall = true;
    }
    if (supportedParams.some((param) => REASONING_PARAMETERS.has(param))) {
      next = { ...next, canReason: true };
      facts.canReason = true;
    }

    const pricing = asRecord(mergedRow.pricing);
    const inputPerM =
      asNonNegativeNumber(pricing?.prompt_per_million) ??
      usdPerTokenToPerMillion(pricing?.prompt);
    const outputPerM =
      asNonNegativeNumber(pricing?.completion_per_million) ??
      usdPerTokenToPerMillion(pricing?.completion);
    const cacheReadPerM =
      asNonNegativeNumber(
        pricing?.input_cache_read_per_million ?? pricing?.cache_read_per_million,
      ) ?? usdPerTokenToPerMillion(pricing?.input_cache_read);
    const cacheWritePerM =
      asNonNegativeNumber(
        pricing?.input_cache_write_per_million ?? pricing?.cache_write_per_million,
      ) ?? usdPerTokenToPerMillion(pricing?.input_cache_write);
    const requestPrice = asNonNegativeNumber(pricing?.request);
    const hasTokenPrice = inputPerM !== undefined || outputPerM !== undefined;
    const isFree =
      id === 'orcarouter/free' ||
      extra.is_free_tier === true ||
      (!hasTokenPrice && pricing !== undefined && requestPrice === 0);

    if (isFree) {
      facts.isGeneric = false;
      facts.costPerMInputTokens = 0;
      facts.costPerMOutputTokens = 0;
      facts.costPerMInputCached = undefined;
      facts.costPerMOutputCached = undefined;
      facts.creditsLabel = 'Free';
    } else if (hasTokenPrice) {
      const label = priceLabel(inputPerM, outputPerM);
      facts.isGeneric = false;
      facts.costPerMInputTokens = inputPerM;
      facts.costPerMOutputTokens = outputPerM;
      if (cacheReadPerM !== undefined) facts.costPerMInputCached = cacheReadPerM;
      if (cacheWritePerM !== undefined) facts.costPerMOutputCached = cacheWritePerM;
      if (label) facts.creditsLabel = label;
      if (inputPerM !== undefined && outputPerM !== undefined) {
        recordProviderModelPricing('orcarouter', id, {
          pricing: {
            prompt: inputPerM / 1_000_000,
            completion: outputPerM / 1_000_000,
            ...(cacheReadPerM !== undefined
              ? { input_cache_read: cacheReadPerM / 1_000_000 }
              : {}),
            ...(cacheWritePerM !== undefined
              ? { input_cache_write: cacheWritePerM / 1_000_000 }
              : {}),
          },
        });
      }
    } else {
      // The generic row seeds zero prices; only a published rate may show one.
      facts.costPerMInputTokens = undefined;
      facts.costPerMOutputTokens = undefined;
      facts.costPerMInputCached = undefined;
      facts.costPerMOutputCached = undefined;
      facts.creditsLabel = undefined;
    }

    if (Object.keys(facts).length > 0) this.catalogFacts.set(id, facts);
    return { ...next, ...facts };
  }

  protected override finalizeDiscoveredCatalog(models: ModelDef[]): ModelDef[] {
    return models.map((model) => {
      const facts = this.catalogFacts.get(model.apiModelId ?? model.id);
      const next = facts ? { ...model, ...facts } : model;
      if (next.canReason === true && !next.reasoningLevels?.length) {
        return { ...next, reasoningLevels: [...ORCAROUTER_REASONING_LEVELS] };
      }
      return next;
    });
  }
}
