/**
 * InferHub (https://inferhub.sh) — multi-model OpenAI-compatible gateway on one
 * `ih_` API key.
 *
 * Wire facts from the InferHub docs and live probes on 2026-12-17:
 *
 *   - The OpenAI-compatible surface lives at `https://api.inferhub.sh/v1`.
 *     `GET /v1/models` is a public read-only listing (808 rows live) and
 *     401s a bad key with `invalid_api_key`. Each row carries only
 *     `{ created, id, object, owned_by, tier }`: no context window, output
 *     limit, modalities or reasoning ladder. Those gaps are filled from the
 *     upstream labs' models.dev entries through the cross-lab fallback; the
 *     gateway's own facts (id, tier) always win in `finalizeDiscoveredCatalog`.
 *   - Model ids are either a bare alias (failover across platforms),
 *     `platform/model` (pin to that platform, no failover), an `@tier` suffix
 *     (`@official|@relay|@community`), or the `inferhub/auto` router.
 *   - The same host also speaks Anthropic (`/anthropic`), Gemini (`/gemini`),
 *     Ollama (`/ollama`), the no-account open pool (`/p/open/v1`) and
 *     per-pool (`/p/{pool}/v1`) surfaces. Koryphaios uses the OpenAI Chat
 *     Completions shape, and `config.baseUrl` overrides the default so a
 *     pooled or proxied endpoint works without code changes. Per-request
 *     routing headers (`X-IH-Pool`, `X-IH-Tier`, `X-IH-Exclude`) pass through
 *     `config.headers`.
 *   - No pricing is published. Prices are never invented, so rows stay
 *     `isGeneric: true` and carry no cost.
 *   - Reasoning output is streamed as the standard OpenAI-family
 *     `reasoning_content` delta. InferHub documents no effort ladder of its
 *     own, so `reasoning_effort` is only sent for a model whose catalog
 *     (models.dev) actually declares that level.
 */

import type { ModelDef, ProviderConfig } from '@koryphaios/shared';
import { OpenAIProvider } from './openai';
import { isLikelyChatModelId } from './model-list-cache';

/** InferHub's default OpenAI-compatible API surface. */
export const INFERHUB_BASE_URL = 'https://api.inferhub.sh/v1';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asTrimmedString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * Rows the shared denylist misses: InferHub lists image, speech and embedding
 * models whose ids do not contain the generic tokens. Checked against the
 * whole id with token boundaries so a chat slug like `gpt-5.3-codex` or
 * `inkling-2-*` is never dropped.
 */
const EXTRA_NON_CHAT_PATTERNS: readonly RegExp[] = [
  /(?:^|[-_/.])image(?:[-_/.]|$)/i,
  /(?:^|[-_/.])voice(?:[-_/.]|$)/i,
  /(?:^|[-_/.])bge[-_/.]/i,
  /(?:^|[-_/.])speech(?:[-_/.]|$)/i,
  /(?:^|[-_/.])(?:sora|veo|video|seedream|seedance|hailuo|music|lyria)(?:[-_/.]|$)/i,
  /gpt-live-transcribe/i,
  /voxtral-mini-(?:tts|transcribe)/i,
  /z-image/i,
];

function isInferHubChatModelId(id: string): boolean {
  if (!isLikelyChatModelId(id, 'inferhub')) return false;
  return !EXTRA_NON_CHAT_PATTERNS.some((pattern) => pattern.test(id));
}

export class InferHubProvider extends OpenAIProvider {
  /** Gateway-published facts that later metadata fills must not replace. */
  private readonly catalogFacts = new Map<string, Partial<ModelDef>>();

  constructor(config: ProviderConfig) {
    super(config, 'inferhub', config.baseUrl || INFERHUB_BASE_URL);
  }

  override isAvailable(): boolean {
    return !this.config.disabled && !!(this.config.apiKey || this.config.authToken);
  }

  /** Chat-only filtering: the gateway catalog mixes chat with media/embed rows. */
  protected override isChatModelCandidate(_raw: unknown, id: string): boolean {
    return isInferHubChatModelId(id);
  }

  protected override describeDiscoveredDef(def: ModelDef, id: string): ModelDef {
    if (id === 'inferhub/auto' || id === 'auto') return { ...def, name: 'InferHub Auto' };
    // Keep the platform namespace visible so a pinned `platform/model` row is
    // distinguishable from the bare failover alias with the same tail.
    if (id.includes('/')) return { ...def, name: id };
    return def;
  }

  protected override enrichDiscoveredModel(raw: unknown, def: ModelDef): ModelDef {
    const row = asRecord(raw);
    const id = def.apiModelId ?? def.id;
    const facts: Partial<ModelDef> = {
      // No published pricing: never let a zero placeholder read as a real rate.
      isGeneric: true,
      costPerMInputTokens: undefined,
      costPerMOutputTokens: undefined,
      costPerMInputCached: undefined,
      costPerMOutputCached: undefined,
    };
    const tier = asTrimmedString(row?.tier);
    if (tier) facts.creditsLabel = tier.toLowerCase();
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
   * InferHub publishes no effort ladder of its own. Send `reasoning_effort`
   * only when the model's catalog metadata (models.dev) declares the selected
   * level; otherwise omit the field rather than inventing a value.
   */
  protected override applyReasoningControls(
    params: Record<string, unknown>,
    options: { canReason: boolean; effort: string | undefined; modelDef?: ModelDef },
  ): void {
    const { canReason, effort, modelDef } = options;
    if (!canReason || !effort) return;
    const requested = effort.toLowerCase();
    const levels = (modelDef?.reasoningLevels ?? []).map((level) => level.toLowerCase());
    if (!levels.includes(requested)) return;
    params.reasoning_effort = requested;
  }
}
