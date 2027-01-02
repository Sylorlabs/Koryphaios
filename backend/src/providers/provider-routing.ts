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
import { enabledCatalog, modelSelection } from './model-availability';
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

function routingCatalog(host: ProviderRoutingHost | undefined, provider: Provider) {
  const catalog = provider.listModels();
  const configured =
    host?.providerConfigs.get(provider.name)?.selectedModels ?? provider.config?.selectedModels;
  return enabledCatalog(catalog, modelSelection(provider.name, catalog, configured));
}

/** Without an allowlist, a preferred provider can perform its normal live
 * admission check even if discovery has not completed yet. */
function allowsModel(host: ProviderRoutingHost, provider: Provider, modelId: string): boolean {
  const configured =
    host.providerConfigs.get(provider.name)?.selectedModels ?? provider.config?.selectedModels;
  return (
    !configured?.length ||
    routingCatalog(host, provider).some(
      (model) => model.id === modelId || model.aliases?.includes(modelId),
    )
  );
}

/** A scoped adapter has already proved a unique live B model. Check the
 * user's enabled-model intent against that exact row, never A's picker. This
 * does not change the ordinary preferred/auto routing contract. */
export function allowsExplicitAccountModel(
  provider: ProviderName, model: Readonly<{ id: string; apiModelId?: string; aliases?: readonly string[] }>,
  requested: string, configured: string[] | undefined,
): boolean {
  if (!requested || (model.id !== requested && model.apiModelId !== requested)) return false;
  const row = { id: model.id, apiModelId: model.apiModelId, aliases: model.aliases ? [...model.aliases] : undefined };
  return enabledCatalog([row], modelSelection(provider, [row], configured)).length === 1;
}

/** Find the best available provider for a given model ID. */
export function findProviderForModel(
  host: ProviderRoutingHost,
  modelId: string,
): Provider | undefined {
  const scoped = currentProviderExecutionScope();
  for (const provider of host.getAvailable()) {
    if (!scoped && host.isCircuitOpen(provider.name)) continue;

    if (
      routingCatalog(scoped ? undefined : host, provider).some(
        (m) => m.id === modelId || m.aliases?.includes(modelId),
      )
    ) {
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
  if (preferredProvider === 'github-models') return undefined;
  const scope = currentProviderExecutionScope();
  if (scope) {
    const candidates = preferredProvider
      ? [scope.providers.get(preferredProvider)]
      : [...scope.providers.values()];
    return candidates.find(
      (provider) =>
        provider?.name !== 'github-models' && provider?.isAvailable() &&
        routingCatalog(undefined, provider).some(
          (model) => model.id === modelId || model.aliases?.includes(modelId),
        ),
    );
  }
  // A supplied provider is an ownership boundary. Catalog aliases can be
  // shared across a CLI, several APIs and a paid gateway. Looking up the
  // bare id first can move work onto a different account without consent.
  if (preferredProvider) {
    const requested = host.providers.get(preferredProvider);
    return requested?.isAvailable() &&
      !host.isCircuitOpen(preferredProvider) &&
      allowsModel(host, requested, modelId)
      ? requested
      : undefined;
  }
  const modelDef = resolveModel(modelId);
  if (modelDef) {
    const catalogProvider = host.providers.get(modelDef.provider);
    if (catalogProvider?.name !== 'github-models' && catalogProvider?.isAvailable() && !host.isCircuitOpen(catalogProvider.name)) {
      return allowsModel(host, catalogProvider, modelId) ? catalogProvider : undefined;
    }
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
      const model = routingCatalog(undefined, provider)[0];
      if (model) return { model: model.id, provider: provider.name };
    }
    return undefined;
  }
  // Try capability-based selection first — picks the best model by tier,
  // context window, and capabilities rather than insertion order.
  const capability = host.findBestModel();
  if (capability) {
    const provider = host.providers.get(capability.provider);
    if (
      provider?.name !== 'github-models' && provider?.isAvailable() &&
      !host.isCircuitOpen(provider.name) &&
      allowsModel(host, provider, capability.model)
    )
      return capability;
  }
  // Fallback: original blind first-match for edge cases where the
  // capability registry has no candidates (e.g. all legacy models).
  for (const provider of host.getAvailable()) {
    if (provider.name === 'vertexai' || host.isCircuitOpen(provider.name)) continue;
    const models = routingCatalog(host, provider).filter((m) => !isLegacyModel(m));
    const first = models[0];
    if (first) return { model: first.id, provider: provider.name as ProviderName };
  }
  return undefined;
}
