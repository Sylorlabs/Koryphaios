/**
 * CanTrustAI (https://cantrustai.xyz) — multi-model gateway paid in compute
 * credits, with an OpenAI-compatible developer API on one key.
 *
 * Wire facts, from the vendor's llms.txt, web app and unauthenticated probes on
 * 2026-12-01:
 *
 *   - Chat is `POST https://api.cantrustai.xyz/v1/chat/completions` with a
 *     bearer key. There is no `/v1/models`.
 *   - `GET /api/v1/models` is public and OpenRouter-shaped: context window,
 *     output limit, modalities, the exact `supported_parameters` per model and
 *     a `reasoning` object carrying the model's effort ladder.
 *   - `GET /api/models` is the public storefront list: which models are offered
 *     (`listed`), their kind, market prices and the discount CanTrustAI covers.
 *   - `GET /v1/balance` rejects a bad key with 401. Because both catalogs are
 *     public, that route — not a catalog — is what proves a key.
 *
 * Prices: a request is discounted only up to a per-request subsidy cap, so the
 * catalog's discounted per-token rate understates any request that passes it.
 * The market price is recorded, as the most a request can cost, and the
 * discount is shown as its own label.
 *
 * The separate `/v1/agent/*` API, which settles each request on-chain without
 * an account, is deliberately not used.
 *
 * No authenticated request has been executed: no CanTrustAI key was available.
 */

import type { ModelDef, ProviderConfig } from '@koryphaios/shared';
import { recordProviderModelPricing } from '../pricing';
import { providerLog } from '../logger';
import { OpenAIProvider } from './openai';
import type { StreamRequest } from './types';

export const CANTRUSTAI_API_BASE_URL = 'https://api.cantrustai.xyz/v1';

const CATALOG_TIMEOUT_MS = 15_000;

/** Effort names the catalog uses, lightest first. */
const EFFORT_ORDER: readonly string[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asPrice(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function lowerStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim().toLowerCase());
}

/** Binary float noise (`0.09999999999999999`) must not reach the picker. */
function tidyPrice(value: unknown): number | undefined {
  const price = asPrice(value);
  return price === undefined ? undefined : Math.round(price * 1e6) / 1e6;
}

function discountLabel(storefront: Record<string, unknown>): string | undefined {
  const percent = asPrice(storefront.discountPercent);
  const cap = asPrice(storefront.maxSubsidyUsd);
  if (!percent || !cap) return undefined;
  return `${percent}% off, up to $${cap.toFixed(2)} per request`;
}

async function fetchCatalogRows(url: string, key: 'data' | 'models'): Promise<unknown[]> {
  const response = await fetch(url, {
    headers: { 'User-Agent': 'Koryphaios/1.0' },
    signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw Object.assign(new Error(`CanTrustAI catalog answered ${response.status}`), {
      status: response.status,
    });
  }
  const rows = asRecord(await response.json())?.[key];
  if (!Array.isArray(rows)) throw new Error('CanTrustAI catalog sent no model list');
  return rows;
}

export class CanTrustAIProvider extends OpenAIProvider {
  /** Reasoning models with an on/off switch but no published effort ladder. */
  private readonly toggleOnly = new Set<string>();

  constructor(config: ProviderConfig) {
    super(config, 'cantrustai', config.baseUrl || CANTRUSTAI_API_BASE_URL);
  }

  /** Both catalogs are public, so no credential is sent to either. */
  protected override async listRemoteModels(): Promise<unknown[]> {
    const origin = new URL(this.baseUrl ?? CANTRUSTAI_API_BASE_URL).origin;
    const [models, storefront] = await Promise.all([
      fetchCatalogRows(`${origin}/api/v1/models`, 'data'),
      fetchCatalogRows(`${origin}/api/models`, 'models').catch((err: unknown) => {
        providerLog.debug(
          { provider: 'cantrustai', err: err instanceof Error ? err.message : String(err) },
          'CanTrustAI storefront list unavailable; models stay unpriced',
        );
        return [] as unknown[];
      }),
    ]);
    const byId = new Map(storefront.map((row) => [asRecord(row)?.id, asRecord(row)]));
    return models.map((row) => ({ ...asRecord(row), storefront: byId.get(asRecord(row)?.id) }));
  }

  /** Text chat models CanTrustAI currently offers; image generators are not. */
  protected override isChatModelCandidate(raw: unknown, _id: string): boolean {
    const row = asRecord(raw);
    if (!row) return false;
    const storefront = asRecord(row.storefront);
    if (storefront?.kind === 'image' || storefront?.listed === false) return false;
    const outputs = lowerStrings(asRecord(row.architecture)?.output_modalities);
    return outputs.includes('text') && !outputs.includes('image');
  }

  protected override enrichDiscoveredModel(raw: unknown, def: ModelDef): ModelDef {
    const row = asRecord(raw);
    if (!row) return def;
    const id = def.apiModelId ?? def.id;
    // The generic reader would record the discounted rate as the price.
    const { pricing: _discounted, reasoning: _reasoning, storefront: _store, ...facts } = row;
    const next: ModelDef = {
      ...super.enrichDiscoveredModel(facts, def),
      costPerMInputTokens: undefined,
      costPerMOutputTokens: undefined,
    };

    const inputs = lowerStrings(asRecord(row.architecture)?.input_modalities);
    if (inputs.length > 0) {
      next.vision = inputs.includes('image');
      next.supportsAttachments = next.vision;
    }
    const supported = new Set(lowerStrings(row.supported_parameters));
    if (supported.size > 0) next.functionCall = supported.has('tools');

    const reasoning = asRecord(row.reasoning);
    const reasons = !!reasoning && supported.has('reasoning');
    this.toggleOnly.delete(id);
    next.canReason = reasons;
    if (reasons) {
      const efforts = lowerStrings(reasoning.supported_efforts);
      const ladder = EFFORT_ORDER.filter((effort) => efforts.includes(effort));
      if (ladder.length > 0) {
        next.reasoningLevels = ladder;
      } else if (reasoning.mandatory === false) {
        this.toggleOnly.add(id);
        next.reasoningLevels = ['none', 'high'];
      }
    }

    const storefront = asRecord(row.storefront);
    const market = asRecord(storefront?.pricing);
    const input = tidyPrice(market?.inputPerMToken);
    const output = tidyPrice(market?.outputPerMToken);
    if (storefront && input !== undefined && output !== undefined) {
      next.costPerMInputTokens = input;
      next.costPerMOutputTokens = output;
      next.isGeneric = false;
      const label = discountLabel(storefront);
      if (label) next.creditsLabel = label;
      recordProviderModelPricing('cantrustai', id, {
        pricing: { prompt: input / 1_000_000, completion: output / 1_000_000 },
      });
    }
    return next;
  }

  protected override applyReasoningControls(
    params: Record<string, unknown>,
    options: {
      canReason: boolean;
      effort: string | undefined;
      modelDef?: ModelDef;
      requestModel: string;
    },
  ): void {
    const { canReason, effort, modelDef, requestModel } = options;
    if (!canReason || !effort || !modelDef?.reasoningLevels?.includes(effort)) return;
    params.reasoning = this.toggleOnly.has(requestModel)
      ? { enabled: effort !== 'none' }
      : { effort };
  }

  protected override decorateRequestParams(
    params: Record<string, unknown>,
    _request: StreamRequest,
    modelDef?: ModelDef,
  ): void {
    // A harness-set temperature must not reach a model that does not take one.
    if (modelDef?.parameters && !modelDef.parameters.some((p) => p.key === 'temperature')) {
      delete params.temperature;
    }
  }
}
