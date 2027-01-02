/**
 * RoutingServiceEnhanced
 *
 * Enhanced routing service that encapsulates the routing logic from KoryManager.
 * This is a drop-in replacement for the inline methods in manager.ts.
 */

import type { WorkerDomain, ProviderName, KoryphaiosConfig } from '@koryphaios/shared';
import { resolveModel, isLegacyModel, getNonLegacyModels } from '../../providers';
import { splitProviderKey } from '../../providers/provider-key';
import { DOMAIN } from '../../constants';
import { koryLog } from '../../logger';
import type { ProviderRegistry } from '../../providers/registry';
import { SmartRouterService } from './SmartRouterService';

export interface RoutingDecision {
  model: string;
  provider: ProviderName | undefined;
}

/**
 * A pinned model the user (or a manager control) asked for that no registered
 * provider can serve.
 *
 * This must fail the turn. The previous behavior silently fell through to the
 * smart router, so an unrecognized picker id was answered by whatever provider
 * won scoring — observed live: `antigravity-claude-sonnet-5-5`,
 * `codebuddy-default` and `freebuff/cli-default` were all answered by
 * `workbuddy-desktop` while the user believed they were talking to a CLI.
 * Silent substitution is worse than an error: it costs a full turn and hides
 * the misconfiguration.
 */
export class UnknownPreferredModelError extends Error {
  readonly code = 'UNKNOWN_PREFERRED_MODEL';
  constructor(
    readonly requested: string,
    readonly available: string[],
  ) {
    const hint = available.length
      ? ` Available models: ${available.slice(0, 12).join(', ')}${available.length > 12 ? `, … (${available.length} total)` : ''}.`
      : ' No provider is currently available — connect one in Settings.';
    super(
      `Model "${requested}" is not available on any connected provider.` +
        `${hint} Pick a model from the picker or reconnect its provider.`,
    );
    this.name = 'UnknownPreferredModelError';
  }
}

/**
 * Split a `provider:model` string, preserving colons in the model part (e.g.
 * `codex:codex-account:YWNjb3VudA:gpt-5.6-sol`) and the `custom:<slug>` key
 * prefix of user-defined providers (e.g. `custom:my-llm:my-model-a`).
 */
export function splitProviderModel(value: string): { provider: ProviderName; model: string } {
  return splitProviderKey(value);
}

export interface RoutingServiceEnhancedConfig {
  config: KoryphaiosConfig;
  providers?: ProviderRegistry;
}

/**
 * Enhanced routing service that handles model/provider selection.
 * Extracted from KoryManager to reduce its line count.
 */
export class RoutingServiceEnhanced {
  private config: KoryphaiosConfig;
  private smartRouter: SmartRouterService | undefined;
  private providers: ProviderRegistry | undefined;

  constructor(deps: RoutingServiceEnhancedConfig) {
    this.config = deps.config;
    this.providers = deps.providers;
    if (deps.providers) {
      this.smartRouter = new SmartRouterService(deps.providers);
    }
  }

  /** Providers a pinned model may actually run on. */
  private availableStatuses(): ReturnType<ProviderRegistry['getStatus']> {
    if (!this.providers) return [];
    return this.providers
      .getStatus()
      .filter((status) => status.adapterAvailable && status.enabled && !status.circuitOpen);
  }

  /**
   * Cheap provider-name check: a map lookup, never `getStatus()`.
   *
   * Pinned resolution must not reach `getStatus()` when the pin is already
   * answerable from the static catalog or the configured pool — `getStatus()`
   * re-renders every provider's catalogs and is the expensive path every
   * routing decision used to pay for. A registry seam without `get` (test
   * doubles) cannot be validated, so the pin is honored as written. */
  private isRegisteredProvider(name: ProviderName): boolean {
    const registry = this.providers as { get?: (name: ProviderName) => unknown } | undefined;
    if (!registry || typeof registry.get !== 'function') return true;
    return registry.get(name) !== undefined;
  }

  /** Every selectable `provider:model` id, for the failure message on an
   *  unknown pin. The prefixed form is what the picker and this resolver
   *  accept, so the user can paste one straight back. */
  private availableModelIds(): string[] {
    const ids: string[] = [];
    for (const status of this.availableStatuses()) {
      for (const id of status.models) {
        const key = `${status.name}:${id}`;
        if (!ids.includes(key)) ids.push(key);
      }
    }
    return ids;
  }

  /**
   * Resolve one explicit model pin, or return undefined so the caller can fail
   * the turn with `UnknownPreferredModelError`.
   *
   * Order matters, because a picker id is not always `provider:model`:
   *   1. `provider:model` whose provider is connected → honor it literally, so
   *      an account handle like `codex:codex-account:<b64>:<model>` keeps every
   *      colon in its model part.
   *   2. The WHOLE string as a live catalog model id. Picker ids can merely
   *      LOOK provider-scoped — `codex-account:<b64>:<model>`,
   *      `codebuddy-default` — and step 1 must not misread their first segment
   *      as a provider name.
   *   3. The bundled static catalog.
   *   4. A model alias.
   */
  private resolvePinnedModel(preferred: string): RoutingDecision | undefined {
    const value = preferred.trim();
    if (!value || value === 'auto') return undefined;

    if (value.includes(':')) {
      const { provider: p, model: m } = splitProviderModel(value);
      if (m && this.isRegisteredProvider(p)) return { provider: p, model: m };
    }

    const staticDef = resolveModel(value);
    if (staticDef) return { model: value, provider: staticDef.provider };

    // Only a pin the static catalog cannot answer pays for the live catalogs:
    // an account-scoped handle (`codex-account:<b64>:<model>`) or a bare
    // picker id (`codebuddy-default`).
    const statuses = this.availableStatuses();
    // A bare id shared by two connected providers is not a route. Insertion
    // order is unrelated to which account the user intended to use.
    const exact = statuses.filter((status) =>
      status.models.includes(value) || status.allAvailableModels.some((model) => model.id === value),
    );
    const matches = exact.length
      ? exact.map((status) => ({ provider: status.name, model: value }))
      : statuses.flatMap((status) => status.allAvailableModels
          .filter((model) => model.aliases?.includes(value))
          .map((model) => ({ provider: status.name, model: model.id })));
    if (matches.length > 1) {
      throw new Error(
        `Model "${value}" is ambiguous. Choose a specific route: ${matches.map((m) => `${m.provider}:${m.model}`).join(', ')}.`,
      );
    }
    if (matches.length === 1) return matches[0];

    return undefined;
  }

  /**
   * Build a fallback chain for a starting model.
   * Returns an array of model IDs to try in order.
   */
  buildFallbackChain(startModelId: string): string[] {
    const fallbacks = this.config.fallbacks ?? {};
    const chain: string[] = [];
    const seen = new Set<string>();
    const stack: string[] = [startModelId];

    while (stack.length > 0 && chain.length < 25) {
      const modelId = stack.pop()!;
      if (seen.has(modelId) || isLegacyModel(modelId)) continue;
      seen.add(modelId);
      chain.push(modelId);
      const next = fallbacks[modelId];
      if (Array.isArray(next)) {
        for (let i = next.length - 1; i >= 0; i--) stack.push(next[i]!);
      }
    }

    return chain;
  }

  /**
   * Resolves the routing (model/provider) for a domain.
   * Prioritizes user selection when provided.
   * When avoidLegacy is true, never returns a legacy/deprecated model.
   *
   * Auto mode order:
   *   1. Explicit provider:model string → honor as-is
   *   2. Bare model ID (not "auto") → look up in catalog
   *   3. Category assignment in config → honor
   *   4. SmartRouterService (task-aware, live-catalog) if available
   *   5. DOMAIN.DEFAULT_MODELS static fallback
   */
  resolveActiveRouting(
    preferredModel?: string,
    domain: WorkerDomain = 'general',
    avoidLegacy = false,
    prompt?: string,
    preferCheap?: boolean,
    sessionId?: string,
  ): RoutingDecision {
    let out: RoutingDecision;

    if (preferredModel && preferredModel !== 'auto') {
      // A pinned model is a promise to the user: serve exactly that, or fail
      // the turn naming what is available. Never substitute.
      const pinned = this.resolvePinnedModel(preferredModel);
      if (!pinned) {
        koryLog.warn(
          { event: 'routing_pinned_unresolved', sessionId, requestedModel: preferredModel, domain },
          'Pinned model does not resolve on any connected provider — failing the turn',
        );
        throw new UnknownPreferredModelError(preferredModel, this.availableModelIds());
      }
      koryLog.info(
        {
          event: 'routing_decision',
          auto: false,
          sessionId,
          model: pinned.model,
          provider: pinned.provider,
          domain,
        },
        'Pinned model route',
      );
      out = pinned;
    } else {
      const assignment = this.config.assignments?.[domain];
      if (assignment && assignment.includes(':')) {
        out = splitProviderModel(assignment);
      } else if (this.smartRouter) {
        // Task-aware selection from live catalog
        const decision = this.smartRouter.route({ prompt, domain, preferCheap, sessionId });
        if (decision) {
          out = { model: decision.model, provider: decision.provider };
        } else {
          // SmartRouter returned nothing (no providers) — fall through to static default.
          // resolveModel may return undefined (no bundled catalog); provider is unknown
          // until live discovery reports it.
          const modelId = DOMAIN.DEFAULT_MODELS[domain] ?? DOMAIN.DEFAULT_MODELS.general;
          const def = resolveModel(modelId);
          out = { model: modelId, provider: def?.provider };
        }
      } else {
        const modelId = DOMAIN.DEFAULT_MODELS[domain] ?? DOMAIN.DEFAULT_MODELS.general;
        const def = resolveModel(modelId);
        out = { model: modelId, provider: def?.provider };
      }
    }

    if (avoidLegacy && (!preferredModel||preferredModel==='auto') && isLegacyModel(out.model)) {
      const nonLegacy = getNonLegacyModels();
      const sameProvider = nonLegacy.find((m) => m.provider === out.provider);
      const fallback = sameProvider ?? nonLegacy[0];
      if (fallback) out = { model: fallback.id, provider: fallback.provider };
    }

    return out;
  }

  /**
   * Parse a provider:model string into components.
   */
  parseProviderModel(providerModel: string): { provider: ProviderName; model: string } | null {
    if (!providerModel.includes(':')) return null;
    return splitProviderModel(providerModel);
  }

  /**
   * Check if a model ID is valid.
   */
  isValidModel(modelId: string): boolean {
    return resolveModel(modelId) !== null;
  }

  /**
   * Get the default model for a domain.
   */
  getDefaultModelForDomain(domain: WorkerDomain): string {
    return DOMAIN.DEFAULT_MODELS[domain] ?? DOMAIN.DEFAULT_MODELS.general;
  }
}
