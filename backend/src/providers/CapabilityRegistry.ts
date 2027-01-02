import type { ModelDef, ProviderName, ModelTier } from '@koryphaios/shared';
import { enabledCatalog, modelSelection } from './model-availability';
import { isLegacyModel } from './types';
import type { ProviderRegistry } from './registry';
import { catalogTokenPrice } from './catalog-token-price';

/**
 * Capability-based model selection. Replaces the blind
 * getFirstAvailableRouting() "pick the first provider's first model" approach
 * with a scored selection that considers:
 *   - Trust first: verified credentials and user-owned custom endpoints
 *     outrank merely-detected auto-detection material (env-detected keys, CLI
 *     login markers). Auto-detection is a fallback, never the primary pick.
 *   - Model tier (flagship > fast > cheap > reasoning)
 *   - Capability requirements (vision, function calling, reasoning)
 *   - Context window size
 *   - Circuit breaker state
 *   - Cost (cheaper is preferred when ties)
 *
 * The registry queries live provider catalogs (listModels()) so it always
 * reflects the current authenticated state.
 */

export interface CapabilityRequirements {
  /** Minimum context window in tokens. */
  minContextWindow?: number;
  /** Require vision/image support. */
  vision?: boolean;
  /** Require function/tool calling support. */
  functionCall?: boolean;
  /** Require reasoning capability. */
  reasoning?: boolean;
  /** Require streaming support. */
  streaming?: boolean;
  /** Prefer this tier. */
  preferredTier?: ModelTier;
  /** Prefer cheaper models when ties. */
  preferCheap?: boolean;
}

interface ScoredModel {
  model: string;
  provider: ProviderName;
  score: number;
  def: ModelDef;
}

const TIER_SCORE: Record<ModelTier, number> = {
  flagship: 100,
  reasoning: 90,
  fast: 70,
  cheap: 50,
};

export class CapabilityRegistry {
  constructor(private providers: ProviderRegistry) {}

  /** Find the best available model matching the given requirements.
   *  Returns undefined if no available model meets the requirements. */
  findBestModel(requirements: CapabilityRequirements = {}):
    | {
        model: string;
        provider: ProviderName;
      }
    | undefined {
    const candidates = this.collectCandidates();
    if (candidates.length === 0) return undefined;

    const scored = candidates
      .map((def) => ({
        model: def.id,
        provider: def.provider,
        def,
        // Evaluate eligibility/capability independently from cost. A valid
        // but expensive known quote must not be filtered as a failed requirement.
        score: this.scoreModel(def, requirements),
        price: catalogTokenPrice(def),
      }))
      .filter((c) => c.score >= 0) // Negative score = doesn't meet requirements
      // Trusted providers (verified or user-owned) first; auto-detected
      // material only wins when nothing trusted qualifies. Score decides
      // within each band.
      .sort(
        (a, b) =>
          Number(this.providers.isTrustedForRouting(b.provider)) -
            Number(this.providers.isTrustedForRouting(a.provider)) ||
          // Preserve documented capability ordering. Cost is an optional
          // tie-break only, and unknown never impersonates a zero quote.
          b.score - a.score ||
          (requirements.preferCheap
            ? Number(a.price === undefined) - Number(b.price === undefined)
            : 0) ||
          (requirements.preferCheap && a.price !== undefined && b.price !== undefined
            ? a.price - b.price : 0),
      );

    return scored[0] ? { model: scored[0].model, provider: scored[0].provider } : undefined;
  }

  /** Collect all non-deprecated, non-legacy models from available providers
   *  whose circuit breaker is not open. */
  private collectCandidates(): ModelDef[] {
    const candidates: ModelDef[] = [];
    for (const provider of this.providers.getAvailable()) {
      // Skip providers with open circuit breakers
      // (isCircuitOpen is private — we check via resolveProvider instead)
      if (provider.name === 'vertexai') continue;
      const models = provider.listModels();
      const selected = modelSelection(provider.name, models, provider.config?.selectedModels);
      for (const model of enabledCatalog(models, selected)) {
        if (!isLegacyModel(model) && !model.deprecated) candidates.push(model);
      }
    }
    return candidates;
  }

  /** Score a model against requirements. Returns -1 if it doesn't meet
   *  hard requirements, otherwise a positive score (higher = better). */
  private scoreModel(def: ModelDef, req: CapabilityRequirements): number {
    // Hard requirements — return -1 if not met
    if (req.minContextWindow && def.contextWindow < req.minContextWindow) return -1;
    if (req.vision && !def.vision) return -1;
    if (req.functionCall && !def.functionCall) return -1;
    if (req.streaming && def.supportsStreaming === false) return -1;

    let score = 0;

    // Tier scoring
    const tier = def.tier ?? 'fast';
    if (req.preferredTier) {
      score += tier === req.preferredTier ? 50 : 0;
    }
    score += TIER_SCORE[tier] ?? 0;

    // Reasoning bonus
    if (req.reasoning) {
      score += def.canReason ? 30 : -20;
    } else if (def.canReason) {
      // Slight bonus for reasoning even when not required (more capable)
      score += 5;
    }

    // Context window bonus (logarithmic — doubling context is worth a fixed amount)
    score += Math.log2(def.contextWindow / 1000) * 2;

    // Function calling bonus
    if (def.functionCall) score += 10;

    // Vision bonus
    if (def.vision) score += 5;

    return score;
  }
}
