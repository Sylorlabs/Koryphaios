// Resolve provider rates first. Only verified OpenRouter rates may value an equivalent.
import { getModelsDevPricing } from './providers/models-dev';
import {
  getCachedOpenRouterModelPricing,
  getCachedOpenRouterPricingCatalog,
} from './providers/openrouter-pricing';
import { resolveFreebuffOpenRouterPricing } from './providers/freebuff-model-catalog';

export interface ResolvedPricing {
  inPerM: number;
  outPerM: number;
  cacheReadPerM?: number;
  cacheWritePerM?: number;
  source: 'models.dev' | 'provider-rate' | 'openrouter-equivalent';
}

/** Providers billed by subscription — no per-token dollar spend. */
export const SUBSCRIPTION_PROVIDERS = new Set([
  'claude',
  'codex',
  'copilot',
  'cursor',
  'devin',
  'grok',
  'antigravity',
  'kilocode',
  'freebuff',
  // Qoder, Hermes Agent, and Devin are subscription/logged-in CLI harnesses: the CLI
  // consumes its own account quota, so Kory never assigns per-token dollars.
  'qoder',
  'hermes',
]);

const providerRates = new Map<string, ResolvedPricing>();

/**
 * Ceiling for a single provider-published USD rate, in dollars per million
 * tokens. No real model is priced anywhere near this; a larger number is a
 * different unit (for example a gateway's internal credit units) and must not
 * be billed as dollars.
 */
const MAX_PROVIDER_RATE_PER_M_USD = 10_000;

/** Store only rates explicitly published by this provider's model endpoint. */
export function recordProviderModelPricing(provider: string, model: string, raw: unknown): void {
  // OpenCode catalogs belong to CLI account/profile and upstream; this shared
  // registry has neither identity. Actual ACP-reported cost is separate.
  if (provider === 'opencode' || !raw || typeof raw !== 'object') return;
  const entry = raw as Record<string, unknown>;
  // Some OpenAI-compatible catalogs publish a USD per-token price object next
  // to `pricing`, which can be quoted in the gateway's own internal units
  // (0G's `pricing.prompt` is ~1e14 while `pricing_usd.prompt` is 0.000008).
  // Prefer the explicitly USD-denominated object when it is present.
  const usdPricing = entry.pricing_usd;
  const pricing = (usdPricing && typeof usdPricing === 'object' ? usdPricing : entry.pricing) as
    Record<string, unknown> | undefined;
  if (!pricing || typeof pricing !== 'object') return;
  const rate = (value: unknown): number | undefined => {
    if (typeof value !== 'number' && typeof value !== 'string') return undefined;
    if (typeof value === 'string' && !value.trim()) return undefined;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) return undefined;
    const perM = parsed * 1_000_000;
    return perM <= MAX_PROVIDER_RATE_PER_M_USD ? perM : undefined;
  };
  const input = rate(pricing.prompt);
  const output = rate(pricing.completion);
  if (input === undefined || output === undefined) return;
  providerRates.set(`${provider}::${model}`, {
    inPerM: input,
    outPerM: output,
    cacheReadPerM: rate(pricing.input_cache_read ?? pricing.cache_read),
    cacheWritePerM: rate(pricing.input_cache_write ?? pricing.cache_write),
    source: 'provider-rate',
  });
}

/** Resolve the serving provider's price, then an explicitly attributed equivalent. */
export function resolvePricing(provider: string, model: string): ResolvedPricing | null {
  // This API has no account identity. Never substitute another account or
  // an equivalent gateway rate for OpenCode's unknown actual serving price.
  if (provider === 'opencode') return null;
  const remote = providerRates.get(`${provider}::${model}`);
  if (remote) return remote;
  if (
    provider === 'freebuff' ||
    model.startsWith('freebuff/catalog-') ||
    model.startsWith('freebuff-account:')
  ) {
    const openRouterCatalog = getCachedOpenRouterPricingCatalog();
    const freebuffOfficial = openRouterCatalog
      ? resolveFreebuffOpenRouterPricing(openRouterCatalog, model)
      : null;
    if (freebuffOfficial) {
      return {
        inPerM: freebuffOfficial.prompt * 1_000_000,
        outPerM: (freebuffOfficial.completion ?? 0) * 1_000_000,
        cacheReadPerM:
          freebuffOfficial.inputCacheRead === undefined
            ? undefined
            : freebuffOfficial.inputCacheRead * 1_000_000,
        cacheWritePerM:
          freebuffOfficial.inputCacheWrite === undefined
            ? undefined
            : freebuffOfficial.inputCacheWrite * 1_000_000,
        source: 'openrouter-equivalent',
      };
    }
  }
  const live = getModelsDevPricing(provider, model);
  if (live) return { ...live, source: 'models.dev' };
  const official = getCachedOpenRouterModelPricing(model);
  if (official && official.completion !== undefined) {
    return {
      inPerM: official.prompt * 1_000_000,
      outPerM: official.completion * 1_000_000,
      cacheReadPerM:
        official.inputCacheRead === undefined ? undefined : official.inputCacheRead * 1_000_000,
      cacheWritePerM:
        official.inputCacheWrite === undefined ? undefined : official.inputCacheWrite * 1_000_000,
      source: provider === 'openrouter' ? 'provider-rate' : 'openrouter-equivalent',
    };
  }
  const equivalent = getModelsDevPricing('openrouter', model);
  return equivalent ? { ...equivalent, source: 'openrouter-equivalent' } : null;
}

/** Cost in USD from an already-resolved price. */
export function costFromPricing(
  p: ResolvedPricing,
  tokensIn: number,
  tokensOut: number,
  cacheUsage?: { cacheReadTokens?: number; cacheWriteTokens?: number },
): { costUsd: number; source: ResolvedPricing['source'] } {
  const cacheReadTokens = Math.max(0, cacheUsage?.cacheReadTokens ?? 0);
  const cacheWriteTokens = Math.max(0, cacheUsage?.cacheWriteTokens ?? 0);
  const freshInputTokens = Math.max(0, tokensIn - cacheReadTokens - cacheWriteTokens);
  return {
    costUsd:
      (freshInputTokens / 1_000_000) * p.inPerM +
      (cacheReadTokens / 1_000_000) * (p.cacheReadPerM ?? p.inPerM) +
      (cacheWriteTokens / 1_000_000) * (p.cacheWritePerM ?? p.inPerM) +
      (tokensOut / 1_000_000) * p.outPerM,
    source: p.source,
  };
}

/** Cost in USD; null when the model has no verified price. */
export function computeCostUsd(
  provider: string,
  model: string,
  tokensIn: number,
  tokensOut: number,
  cacheUsage?: { cacheReadTokens?: number; cacheWriteTokens?: number },
): { costUsd: number; source: ResolvedPricing['source'] } | null {
  const p = resolvePricing(provider, model);
  if (!p) return null;
  return costFromPricing(p, tokensIn, tokensOut, cacheUsage);
}
