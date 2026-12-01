/**
 * Routing seam of the ProviderRegistry.
 *
 * Owns the read-path that picks which provider serves a model: the trust
 * ranking (`isTrustedForRouting` separates user-verified providers from
 * env-detected fill-ins), the per-model lookup (`findProviderForModel` /
 * `resolveProvider`, both execution-scope aware), and the "auto" fallback
 * pick (`getFirstAvailableRouting`, capability-scored before first-match).
 *
 * All state flows through the narrow `ProviderRoutingHost`; the registry
 * remains the owner of record.
 */

import type { ProviderConfig, ProviderName } from '@koryphaios/shared';
import { currentProviderExecutionScope } from './execution-scope';
import { isLegacyModel, resolveModel, type Provider } from './types';
import type { ProviderVerificationRecord } from './provider-registry-types';

/** The narrow slice of registry state the routing seam reads. */
export interface ProviderRoutingHost {
  providers: Map<ProviderName, Provider>;
  providerConfigs: Map<ProviderName, ProviderConfig>;
  verificationRecords: Map<ProviderName, ProviderVerificationRecord>;
  customProviderIds: Set<ProviderName>;
  acpAgentIds: Set<ProviderName>;
  getAvailable(): Provider[];
  isCircuitOpen(name: ProviderName): boolean;
  /** Capability-scored "best model" pick; undefined when there are no candidates. */
  findBestModel(): { model: string; provider: ProviderName } | undefined;
}

/**
 * True when the provider earned explicit trust for auto-routing: a verified
 * credential, or a user-owned custom endpoint (creating one is explicit by
 * definition). Everything else — env-detected keys, CLI login markers,
 * never-probed configs — ranks as fallback. Auto-detection therefore fills
 * gaps but never outranks a provider the user verified.
 */
export function isTrustedForRouting(host: ProviderRoutingHost, name: ProviderName): boolean {
  if (host.customProviderIds.has(name) || host.providerConfigs.get(name)?.custom) return true;
  // A user-registered ACP agent is an explicit act, like creating a custom endpoint.
  if (host.acpAgentIds.has(name)) return true;
  return host.verificationRecords.get(name)?.state === 'verified';
}

/** Find the best available provider for a given model ID. */
export function findProviderForModel(
  host: ProviderRoutingHost,
  modelId: string,
): Provider | undefined {
  for (const provider of host.getAvailable()) {
    if (host.isCircuitOpen(provider.name)) continue;

    const config = host.providerConfigs.get(provider.name);
    const selected = config?.selectedModels ?? [];

    const listed = provider.listModels();
    const known = listed.some((m) => m.id === modelId || m.aliases?.includes(modelId));
    if (selected.length > 0 && !selected.includes(modelId) && !known) {
      continue;
    }

    if (known) {
      return provider;
    }
  }
  return undefined;
}

/** Resolve the provider that should handle a model. */
export function resolveProvider(
  host: ProviderRoutingHost,
  modelId: string,
  preferredProvider?: ProviderName,
): Provider | undefined {
  const scope = currentProviderExecutionScope();
  if (scope) {
    const candidates = preferredProvider
      ? [scope.providers.get(preferredProvider)]
      : [...scope.providers.values()];
    return candidates.find(
      (provider) =>
        provider?.isAvailable() &&
        provider
          .listModels()
          .some((model) => model.id === modelId || model.aliases?.includes(modelId)),
    );
  }
  const modelDef = resolveModel(modelId);

  if (modelDef) {
    const catalogProvider = host.providers.get(modelDef.provider);
    if (catalogProvider?.isAvailable() && !host.isCircuitOpen(catalogProvider.name))
      return catalogProvider;
    // Catalog provider missing or unavailable: try user's preferred provider if it can serve this model, then any available provider.
    if (preferredProvider) {
      const preferred = host.providers.get(preferredProvider);
      if (
        preferred?.isAvailable() &&
        !host.isCircuitOpen(preferredProvider) &&
        preferred.listModels().some((m) => m.id === modelId)
      )
        return preferred;
    }
    return findProviderForModel(host, modelId);
  }

  if (preferredProvider) {
    const preferred = host.providers.get(preferredProvider);
    if (preferred?.isAvailable() && !host.isCircuitOpen(preferredProvider)) return preferred;
  }
  return findProviderForModel(host, modelId);
}

/** Return the best available model for "auto" fallback, using
 *  capability-based scoring instead of blind first-match. Falls back to
 *  the original first-match behavior if the capability registry returns
 *  nothing (e.g. all providers have open circuit breakers). */
export function getFirstAvailableRouting(
  host: ProviderRoutingHost,
): { model: string; provider: ProviderName } | undefined {
  if (currentProviderExecutionScope()) {
    for (const provider of host.getAvailable()) {
      const model = provider.listModels()[0];
      if (model) return { model: model.id, provider: provider.name };
    }
    return undefined;
  }
  // Try capability-based selection first — picks the best model by tier,
  // context window, and capabilities rather than insertion order.
  const capability = host.findBestModel();
  if (capability) return capability;
  // Fallback: original blind first-match for edge cases where the
  // capability registry has no candidates (e.g. all legacy models).
  for (const provider of host.getAvailable()) {
    if (provider.name === 'vertexai' || host.isCircuitOpen(provider.name)) continue;
    const models = provider.listModels().filter((m) => !isLegacyModel(m));
    const first = models[0];
    if (first) return { model: first.id, provider: provider.name as ProviderName };
  }
  return undefined;
}
