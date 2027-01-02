/**
 * CCode (https://ccode.si) — one paid-plan key for its multi-model gateway.
 *
 * The provider documents an OpenAI-compatible Chat Completions surface at
 * `https://api.ccode.si/v1` plus an Anthropic Messages shape on the same host.
 * Koryphaios uses Chat Completions. Discovery is always the authenticated live
 * `GET /v1/models`; there is deliberately no bundled model table. CCode says
 * that catalog carries the models the key can actually use together with their
 * prices per million tokens, context windows and output limits, so those rows
 * are the only source of picker entries and provider metadata.
 *
 * Account state is likewise provider-owned: `GET /v1/key` reports the key's
 * plan, credits and rate limits, and `GET /v1/limits` reports the 5-hour,
 * weekly and monthly windows. The billing probe in `billing/provider-balances.ts`
 * consumes those endpoints rather than inventing a quota.
 *
 * Live key probe on 2026-11-28: a Free-plan key authenticated successfully but
 * returned an empty model catalog, matching CCode's documented rule that Free
 * usage works only inside the CCode app and external tools need Starter or Pro.
 * Empty is therefore a truthful entitlement result, never a reason to fall back
 * to hardcoded models.
 */

import type { ModelDef, ProviderConfig } from '@koryphaios/shared';
import { buildModelParameters } from '@koryphaios/shared';
import { recordProviderModelPricing } from '../pricing';
import { OpenAIProvider } from './openai';

export const CCODE_BASE_URL = 'https://api.ccode.si/v1';

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asTrimmedString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
  const parsed = typeof value === 'string' ? Number.parseFloat(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function asPositiveInt(value: unknown): number | undefined {
  const parsed = asNumber(value);
  return parsed !== undefined && parsed > 0 ? Math.floor(parsed) : undefined;
}

function firstNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    const parsed = asNumber(value);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function firstPositiveInt(...values: unknown[]): number | undefined {
  for (const value of values) {
    const parsed = asPositiveInt(value);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function firstStringArray(...values: unknown[]): string[] | undefined {
  for (const value of values) {
    if (!Array.isArray(value)) continue;
    const items = value
      .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim().toLowerCase());
    if (items.length) return [...new Set(items)];
  }
  return undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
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

export class CCodeProvider extends OpenAIProvider {
  constructor(config: ProviderConfig) {
    super(config, 'ccode', CCODE_BASE_URL);
  }

  private catalogAuthoritative = false;

  override isAvailable(): boolean {
    return !this.config.disabled && !!(this.config.apiKey || this.config.authToken);
  }

  override async refreshModels(force = false): Promise<void> {
    await super.refreshModels(force);
    // A successful authenticated response is authoritative even when it is
    // empty: CCode deliberately returns no rows to a Free-plan key instead of
    // publishing a hidden model list. Failure leaves any prior successful
    // catalog and authority intact.
    if (!super.getModelDiscoveryError()) this.catalogAuthoritative = true;
  }

  override isModelCatalogAuthoritative(): boolean {
    return this.catalogAuthoritative;
  }

  override getModelDiscoveryError(): string | undefined {
    const discovered = super.getModelDiscoveryError();
    if (discovered) return discovered;
    if (!this.isAvailable()) {
      return 'A CCode API key is required. Create one at https://app.ccode.si/keys. External API access requires a Starter or Pro plan; Free-plan keys return no external models.';
    }
    if (this.catalogAuthoritative && this.listModels().length === 0) {
      return 'The authenticated CCode key is valid but returned no externally usable models. CCode documents that external API access requires a Starter or Pro plan; Free-plan usage is available only inside the CCode app.';
    }
    return undefined;
  }

  /**
   * Intentionally does not call `super`: the generic enrichment assumes
   * OpenRouter-style `pricing.prompt` is USD per token, while CCode documents
   * its prices per million tokens. Every field below is read only when the
   * provider states it; unknown capability data stays unknown.
   */
  protected override enrichDiscoveredModel(raw: unknown, def: ModelDef): ModelDef {
    const row = asRecord(raw);
    if (!row) return def;
    let next: ModelDef = { ...def, apiModelId: def.apiModelId ?? def.id };

    const capabilities = asRecord(row.capabilities) ?? {};
    const limits = asRecord(row.limits) ?? asRecord(row.size_limits) ?? {};
    const pricing = asRecord(row.pricing) ?? {};
    const reasoning = asRecord(row.reasoning) ?? {};
    const architecture = asRecord(row.architecture) ?? {};
    const modalities = asRecord(row.modalities) ?? {};

    const name =
      asTrimmedString(row.display_name) ??
      asTrimmedString(row.displayName) ??
      asTrimmedString(row.label) ??
      asTrimmedString(row.name);
    if (name && name !== next.id) next = { ...next, name };

    const context = firstPositiveInt(
      row.context_window,
      row.contextWindow,
      row.context_length,
      row.context,
      row.max_input_tokens,
      row.max_context_tokens,
      row.context_window_tokens,
      limits.context_window,
      limits.context,
      limits.input,
      limits.max_input_tokens,
    );
    if (context !== undefined) next = { ...next, contextWindow: context, contextVerified: true };

    const maxOutput = firstPositiveInt(
      row.max_output_tokens,
      row.maxOutputTokens,
      row.output_limit,
      row.max_output,
      row.max_completion_tokens,
      row.maximum_output_length,
      row.output_tokens,
      limits.max_output_tokens,
      limits.output,
      limits.max_completion_tokens,
    );
    if (maxOutput !== undefined) next = { ...next, maxOutputTokens: maxOutput };

    // CCode documents prices per million tokens. Accept both the documented
    // per-million names and OpenAI/OpenRouter-shaped aliases, but treat all of
    // them as per-million because that is this endpoint's contract.
    const inputPerM = firstNumber(
      pricing.input_usd_per_1m,
      pricing.input_per_million,
      pricing.input_per_1m,
      pricing.input,
      pricing.prompt,
      row.input_price_per_million,
      row.input_cost_per_million,
      row.input_price,
      row.price_input,
      row.input,
    );
    const outputPerM = firstNumber(
      pricing.output_usd_per_1m,
      pricing.output_per_million,
      pricing.output_per_1m,
      pricing.output,
      pricing.completion,
      row.output_price_per_million,
      row.output_cost_per_million,
      row.output_price,
      row.price_output,
      row.output,
    );
    const cacheReadPerM = firstNumber(
      pricing.cache_read_usd_per_1m,
      pricing.cached_input_usd_per_1m,
      pricing.input_cache_read_usd_per_1m,
      pricing.input_cache_read,
      pricing.cached_input,
      row.cache_read_price_per_million,
      row.cached_input_price,
      row.cached,
      row.cached_input,
    );
    const cacheWritePerM = firstNumber(
      pricing.cache_write_usd_per_1m,
      pricing.input_cache_write_usd_per_1m,
      pricing.input_cache_write,
      pricing.cache_write,
      row.cache_write_price_per_million,
    );
    if (inputPerM !== undefined) next = { ...next, costPerMInputTokens: inputPerM };
    if (outputPerM !== undefined) next = { ...next, costPerMOutputTokens: outputPerM };
    if (cacheReadPerM !== undefined) next = { ...next, costPerMInputCached: cacheReadPerM };
    if (cacheWritePerM !== undefined) next = { ...next, costPerMOutputCached: cacheWritePerM };
    const label = priceLabel(inputPerM, outputPerM);
    if (label) next = { ...next, creditsLabel: label };

    // `createGenericModel` seeds zero prices so arithmetic never crashes; those
    // zeros are placeholders, not a provider statement that the model is free.
    // Remove them unless this catalog row actually published the corresponding
    // price. When both sides are published the row is no longer generic pricing
    // metadata, which also lets the composer picker render the real rate.
    next = { ...next };
    if (inputPerM === undefined) delete next.costPerMInputTokens;
    if (outputPerM === undefined) delete next.costPerMOutputTokens;
    if (cacheReadPerM === undefined) delete next.costPerMInputCached;
    if (cacheWritePerM === undefined) delete next.costPerMOutputCached;
    if (inputPerM !== undefined && outputPerM !== undefined) next.isGeneric = false;

    if (inputPerM !== undefined && outputPerM !== undefined) {
      // The shared pricing registry expects OpenRouter-shaped USD-per-token
      // values and converts them back to per-million itself.
      recordProviderModelPricing('ccode', next.apiModelId ?? next.id, {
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

    const inputModalities =
      firstStringArray(row.input_modalities, architecture.input_modalities, modalities.input) ?? [];
    const outputModalities = firstStringArray(
      row.output_modalities,
      architecture.output_modalities,
      modalities.output,
    );
    if (outputModalities) next = { ...next, outputModalities };
    const vision =
      asBoolean(row.vision) ??
      asBoolean(capabilities.vision) ??
      (inputModalities.includes('image') ? true : undefined);
    if (vision !== undefined) {
      next = {
        ...next,
        vision,
        supportsAttachments:
          next.supportsAttachments ||
          vision ||
          inputModalities.some((modality) =>
            ['image', 'file', 'audio', 'video'].includes(modality),
          ),
      };
    } else if (inputModalities.some((modality) => ['file', 'audio', 'video'].includes(modality))) {
      next = { ...next, supportsAttachments: true };
    }

    const efforts = firstStringArray(
      reasoning.efforts,
      reasoning.supported_efforts,
      reasoning.levels,
      row.reasoning_efforts,
      row.supported_reasoning_efforts,
      row.reasoning_levels,
      row.effort_levels,
      row.efforts,
      capabilities.efforts,
      capabilities.reasoning_efforts,
      capabilities.supported_efforts,
    );
    const reasoningFlag =
      asBoolean(row.reasoning) ??
      asBoolean(row.supports_reasoning) ??
      asBoolean(capabilities.reasoning) ??
      asBoolean(capabilities.reasoning_text) ??
      asBoolean(reasoning.enabled);
    if (efforts?.length) {
      next = {
        ...next,
        canReason: reasoningFlag === false ? false : true,
        reasoningLevels: efforts,
      };
    } else if (reasoningFlag !== undefined) {
      next = { ...next, canReason: reasoningFlag };
    }

    const supportedParameters = firstStringArray(
      row.supported_parameters,
      capabilities.supported_parameters,
    );
    if (supportedParameters) {
      const parameters = buildModelParameters(
        supportedParameters,
        asRecord(row.default_parameters),
        maxOutput ?? next.maxOutputTokens,
      );
      if (parameters.length) next = { ...next, parameters };
    }

    const functionCall =
      asBoolean(row.tool_call) ??
      asBoolean(row.function_call) ??
      asBoolean(capabilities.tools) ??
      asBoolean(capabilities.function_call) ??
      (supportedParameters?.some((key) => key === 'tools' || key === 'function_call')
        ? true
        : undefined);
    if (functionCall !== undefined) next = { ...next, functionCall };

    if (row.deprecated === true || row.lifecycle === 'deprecated')
      next = { ...next, deprecated: true };

    return next;
  }
}
