/**
 * Status-assembly seam of the ProviderRegistry.
 *
 * `assembleProviderStatus` builds the per-provider status rows the Settings
 * surface, model picker, and composer consume: detection vs. verification vs.
 * adapter availability, model lists with parameter gating, capability/
 * lifecycle metadata, and the connection-state derivation. It also doubles as
 * the "user is looking" activity signal for the adaptive catalog scheduler.
 *
 * Reads flow through `ProviderStatusHost`; the registry remains the owner of
 * record.
 */

import type { ModelDef, ProviderAuthMode, ProviderConfig, ProviderName } from '@koryphaios/shared';
import { providerExecutionCapabilities } from '@koryphaios/shared';
import { safeEndpointUrl } from './api-endpoints';
import { FREEBUFF_CLI_DEFAULT_MODEL_ID } from './freebuff-bundled-catalog';
import { getProviderDisplay } from './provider-display';
import type { ModelCatalogMemory } from './model-catalog-memory';
import {
  CLI_HARNESS_PROVIDERS,
  DEDICATED_CAPABILITY_PROVIDER_NAMES,
  generateProviderLabel,
  unavailableProviderReason,
  inferProviderDeployment,
} from './provider-taxonomy';
import { resolveEnabledModelIds } from './model-availability';
import { getCatalogRefreshScheduler } from './catalog-refresh';
import { currentProviderExecutionScope } from './execution-scope';
import {
  BASE_URL_PLACEHOLDERS,
  LLAMACPP_DEFAULT,
  LMSTUDIO_DEFAULT,
  providerDefaultBaseUrl,
} from './constants';
import { lifecycleCapabilities, type Provider } from './types';
import type { ProviderStatusEntry, ProviderVerificationRecord } from './provider-registry-types';
import { isDefinitiveVerificationFailure } from './verification-probes';
import { getCachedProviderAccounts } from './provider-accounts';

/** The narrow slice of registry state the status seam reads. */
export interface ProviderStatusHost {
  providers: Map<ProviderName, Provider>;
  providerConfigs: Map<ProviderName, ProviderConfig>;
  verificationRecords: Map<ProviderName, ProviderVerificationRecord>;
  customProviderIds: Set<ProviderName>;
  acpAgentIds: Set<ProviderName>;
  autoDetectedSources: Map<ProviderName, string>;
  visibleProviderNames(): ProviderName[];
  authModeFor(name: ProviderName): ProviderAuthMode;
  isCircuitOpen(name: ProviderName): boolean;
  hasBedrockEnvironment(): boolean;
  catalogMemory?: ModelCatalogMemory;
}

/** Filter each catalog entry's user-tunable `parameters` down to the keys the
 * provider's adapter actually forwards. A provider without a forwarding set
 * (CLI harnesses, inert adapters) gets everything stripped, so the composer
 * only ever sees settings that would reach the wire. */
export function gateModelParametersToForwarded(
  provider: Provider | undefined,
  models: ModelDef[],
): ModelDef[] {
  const forwarded = provider?.forwardedModelParameters?.();
  return models.map((model) => {
    if (!model.parameters?.length) return model;
    const filtered = forwarded ? model.parameters.filter((def) => forwarded.has(def.key)) : [];
    if (filtered.length === model.parameters.length) return model;
    const next = { ...model };
    if (filtered.length > 0) next.parameters = filtered;
    else delete next.parameters;
    return next;
  });
}

/**
 * Whether the provider has any usable connection material on this machine —
 * an available adapter, a saved key/URL/token, or a system credential source.
 * Presence is not authentication and must never enable an adapter on its own.
 */
export function hasDetectedConnectionMaterial(
  host: Pick<ProviderStatusHost, 'authModeFor' | 'hasBedrockEnvironment'>,
  name: ProviderName,
  config: ProviderConfig | undefined,
  providerAvailable: boolean,
): boolean {
  if (providerAvailable) return true;
  if (!config) return false;
  // A disabled, unverified API-key provider can still have a saved key for
  // retry. Presence is not authentication and must not enable the adapter.
  if (config.disabled) return !!config.apiKey?.trim();
  if (config.custom) return !!config.baseUrl?.trim();
  const authMode = host.authModeFor(name);
  if (authMode === 'env_auth') {
    // A system AWS credential source OR credentials the user entered in
    // Settings (access key ID + secret access key) both count as detected.
    return host.hasBedrockEnvironment() || !!(config.apiKey && config.authToken);
  }
  if (authMode === 'base_url_only') return !!config.baseUrl?.trim();
  if (authMode === 'auth_only') return !!config.authToken?.trim();
  if (authMode === 'api_key_or_auth') {
    return !!(config.apiKey?.trim() || config.authToken?.trim());
  }
  return !!config.apiKey?.trim();
}

/** Get explicit detection, verification, availability, and model status for every provider. */
export function assembleProviderStatus(
  host: ProviderStatusHost,
  options: { refreshModels?: boolean } = {},
): ProviderStatusEntry[] {
  const scope = currentProviderExecutionScope();
  if (scope)
    return [...scope.providers.values()].map((provider) => ({
      name: provider.name,
      enabled: !provider.config.disabled,
      authenticated: provider.isAvailable(),
      adapterAvailable: provider.isAvailable(),
      credentialDetected: true,
      connectionState: provider.isAvailable() ? ('verified' as const) : ('unavailable' as const),
      models: provider.listModels().map((model) => model.id),
      allAvailableModels: gateModelParametersToForwarded(provider, provider.listModels()),
      selectedModels: provider.listModels().map((model) => model.id),
      hideModelSelector: false,
      contextWindowOptions: Array.from(
        new Set(provider.listModels().flatMap((model) => model.contextWindowOptions ?? [])),
      ).sort((a, b) => a - b),
      authMode: 'api_key' as const,
      supportsApiKey: false,
      supportsAuthToken: false,
      requiresBaseUrl: false,
      circuitOpen: false,
      label: provider.config.label ?? String(provider.name),
    }));
  const names = host.visibleProviderNames();
  // A status read means the user is looking at the provider surface (Settings,
  // the model picker, the composer). That counts as activity for the adaptive
  // catalog scheduler, so returning to the app refreshes what is stale instead
  // of waiting out an idle-backoff interval.
  getCatalogRefreshScheduler()?.noteActivity();
  const catalogRefreshState = new Map(
    (getCatalogRefreshScheduler()?.getStatus().providers ?? []).map((p) => [p.name, p]),
  );
  const result: Array<ProviderStatusEntry & { configurationBlocked?: boolean }> = [];

  for (const name of names) {
    const provider = host.providers.get(name);
    const config = host.providerConfigs.get(name);
    const isCustom = host.customProviderIds.has(name) || !!config?.custom;
    const authMode = host.authModeFor(name);
    const circuitOpen = host.isCircuitOpen(name);

    const isProviderAvailable = provider?.isAvailable() ?? false;
    const isEnabled = config ? !config.disabled : false;
    const credentialDetected = hasDetectedConnectionMaterial(
      host,
      name,
      config,
      isProviderAvailable,
    );
    const verification = host.verificationRecords.get(name);
    let allModels = [] as ReturnType<Provider['listModels']>;
    if (isEnabled) {
      if (provider) {
        if (options.refreshModels) {
          provider.refreshModels?.(true);
        }
        allModels = provider.listModels();
      }
      // A definitively rejected login or an unsupported provider must show as
      // empty; transient/runtime-off failures (e.g. Docker stopped for Freebuff)
      // keep serving the last known catalog so cached models stay visible.
      const definitiveFailure =
        verification?.state === 'failed' &&
        (!verification.error || isDefinitiveVerificationFailure(verification.error));
      if (!definitiveFailure && !unavailableProviderReason(name)) {
        allModels = host.catalogMemory?.resolve(name, allModels) ?? allModels;
      }
    }

    // Before account-owned Freebuff catalogs existed, the provider persisted
    // its CLI-default sentinel as the only selected model. That sentinel is
    // a selection policy, not an entitlement restriction: once account rows
    // are available, treating it as an explicit filter hides every real
    // Freebuff model from the main picker. Preserve explicit multi-model
    // selections, but expand this legacy default-only state to the catalog.
    const configuredSelectedModels = config?.selectedModels ?? [];
    const selectedModels =
      name === 'freebuff' &&
      configuredSelectedModels.length === 1 &&
      configuredSelectedModels[0] === FREEBUFF_CLI_DEFAULT_MODEL_ID &&
      allModels.some((model) => model.apiModelId?.startsWith('freebuff/catalog-'))
        ? []
        : configuredSelectedModels;
    const hideModelSelector = config?.hideModelSelector ?? false;
    const contextWindowRange = provider?.contextWindowControl?.();
    // Only real tiers reported by a provider's own catalog can appear in the
    // context selector. A generated ladder would offer budgets the CLI does
    // not accept.
    const contextWindowOptions = Array.from(
      new Set(allModels.flatMap((model) => model.contextWindowOptions ?? [])),
    ).sort((a, b) => a - b);
    const providerUnavailableReason = unavailableProviderReason(name);
    // A failed background refresh keeps the last good catalog (see
    // refreshModelsInBackground), so a stale discovery error must not be
    // shown while the provider still reports models — that is exactly the
    // "Connected · 23/23 models enabled" alongside "No models were
    // reported" contradiction. Discovery trouble is surfaced only when
    // there is actually nothing to offer.
    const discoveryFailure = provider?.getModelDiscoveryError?.();
    // A cold catalog read starts discovery and returns the models already
    // cached, which is none on the first read. Reporting that as a discovery
    // failure made every first visit to a provider card flash "No models were
    // reported" before the request it just started had a chance to finish.
    const discoveryInFlight = provider?.isModelDiscoveryInFlight?.() === true;
    const modelDiscoveryError =
      providerUnavailableReason ??
      (isEnabled &&
      isProviderAvailable &&
      !hideModelSelector &&
      allModels.length === 0 &&
      !discoveryInFlight
        ? (discoveryFailure ??
          'No models were reported by this configured provider. Refresh discovery or check its account and CLI/API authentication.')
        : undefined);

    // All-stale selections resolve to zero live entries → unfiltered,
    // matching the picker rule that an empty enabled list means "all".
    const enabledModels = resolveEnabledModelIds(allModels, selectedModels);

    const blocksChatConfiguration = !!providerUnavailableReason;
    const connectionState = blocksChatConfiguration
      ? ('unavailable' as const)
      : verification?.state === 'verified' &&
          (isProviderAvailable || DEDICATED_CAPABILITY_PROVIDER_NAMES.has(name))
        ? ('verified' as const)
        : verification?.state === 'failed'
          ? ('failed' as const)
          : verification?.state === 'unknown'
            ? ('unknown' as const)
            : verification?.state === 'detected'
              ? ('detected' as const)
              : credentialDetected
                ? ('detected' as const)
                : isEnabled
                  ? ('unknown' as const)
                  : ('not_configured' as const);
    const requiresDeployment = name === 'azure' || name === 'azurecognitive' || name === 'sapai';
    const requiresBaseUrl =
      !blocksChatConfiguration &&
      (isCustom ||
        authMode === 'base_url_only' ||
        name === 'cloudflare' ||
        name === 'modal' ||
        name === 'azure' ||
        name === 'azurecognitive' ||
        name === 'sapai' ||
        // Self-managed GitLab is a different host, so the instance URL has to
        // be configurable even though gitlab.com is the default.
        name === 'gitlab' ||
        // InferHub exposes pooled (/p/…) and dialect surfaces on the same host,
        // so the OpenAI-compatible base URL is operator-configurable.
        name === 'inferhub' ||
        name === 'zai');
    const baseUrlPlaceholder: string | undefined = requiresBaseUrl
      ? (BASE_URL_PLACEHOLDERS[name] ??
        providerDefaultBaseUrl(name) ??
        (name === 'ollama'
          ? 'http://localhost:11434'
          : name === 'llamacpp'
            ? LLAMACPP_DEFAULT
            : name === 'lmstudio'
              ? LMSTUDIO_DEFAULT
              : isCustom
                ? config?.baseUrl || 'https://your-endpoint.example/v1'
                : undefined))
      : undefined;

    const display = getProviderDisplay(name);
    const endpointUrl = safeEndpointUrl(config?.baseUrl ?? providerDefaultBaseUrl(name));
    const modelCatalogUrl = endpointUrl ? `${endpointUrl}/models` : undefined;
    const discoveryStatus = provider as
      (Provider & { getModelDiscoveryHttpStatus?: () => number | undefined }) | undefined;
    const inferredDeployment = inferProviderDeployment(
      name,
      authMode,
      isCustom,
      display?.deployment,
    );

    const offlineReason =
      isEnabled && !isProviderAvailable ? provider?.getOfflineReason?.() : undefined;
    const providerAccounts = getCachedProviderAccounts(String(name), config?.activeAccountId);
    const activeAccountId =
      providerAccounts.find((account) => account.active)?.id ?? config?.activeAccountId;

    result.push({
      name,
      enabled: isEnabled,
      // Keep the compatibility field truthful: detection and adapter
      // construction alone do not establish authenticated provider access.
      authenticated: connectionState === 'verified',
      adapterAvailable: isProviderAvailable,
      credentialDetected,
      connectionState,
      ...(verification &&
        (verification.state === 'verified' || verification.state === 'detected') && {
          verificationScope: verification.scope,
        }),
      ...(catalogRefreshState.get(name)?.catalogStale && { catalogStale: true }),
      ...(verification?.state === 'verified' && { verifiedAt: verification.checkedAt }),
      ...(verification?.error && { verificationError: verification.error }),
      ...(verification?.versionWarning && { versionWarning: verification.versionWarning }),
      ...(offlineReason && { offlineReason }),
      ...(endpointUrl && { endpointUrl }),
      ...(modelCatalogUrl && { modelCatalogUrl }),
      ...(discoveryStatus?.getModelDiscoveryHttpStatus && {
        modelDiscoveryHttpStatus: discoveryStatus.getModelDiscoveryHttpStatus(),
      }),
      models: enabledModels,
      allAvailableModels: gateModelParametersToForwarded(provider, allModels),
      ...(provider?.isModelCatalogAuthoritative?.() === true
        ? { modelCatalogAuthoritative: true }
        : {}),
      selectedModels,
      hideModelSelector,
      ...(config?.contextWindow !== undefined ? { contextWindow: config.contextWindow } : {}),
      contextWindowOptions,
      ...(contextWindowRange ? { contextWindowRange } : {}),
      ...(host.autoDetectedSources.has(name) && {
        autoDetectedSource: host.autoDetectedSources.get(name),
      }),
      authMode,
      supportsApiKey:
        !blocksChatConfiguration &&
        (isCustom ||
          authMode === 'api_key' ||
          authMode === 'api_key_or_auth' ||
          // Bedrock's env_auth mode also accepts explicit AWS keys in Settings.
          name === 'bedrock'),
      supportsAuthToken:
        !blocksChatConfiguration &&
        !CLI_HARNESS_PROVIDERS.has(name) &&
        (authMode === 'auth_only' || authMode === 'api_key_or_auth' || name === 'bedrock'),
      requiresBaseUrl,
      ...(requiresDeployment && { requiresDeployment: true }),
      ...(config?.deployment && { deploymentName: config.deployment }),
      ...(blocksChatConfiguration && { configurationBlocked: true }),
      circuitOpen,
      ...(modelDiscoveryError && { error: modelDiscoveryError }),
      ...(isCustom && {
        custom: true,
        label: config?.label ?? String(name),
        ...(config?.customIcon && { customIcon: config.customIcon }),
      }),
      ...(display?.label && !isCustom && { label: display.label }),
      // Auto-generate a human-readable label for providers without a display entry.
      ...(!display?.label &&
        !isCustom &&
        !String(name).startsWith('remote-') && {
          label: generateProviderLabel(String(name)),
        }),
      ...(display?.iconPath && { iconPath: display.iconPath }),
      deployment: inferredDeployment,
      execution: providerExecutionCapabilities(String(name), inferredDeployment),
      ...(provider && { lifecycle: lifecycleCapabilities(provider) }),
      ...(display?.credentialUrl && { credentialUrl: display.credentialUrl }),
      ...(display?.installCommand && { installCommand: display.installCommand }),
      ...(baseUrlPlaceholder && { baseUrlPlaceholder }),
      // Remote providers (served by another machine) carry an agentic flag so
      // the composer can confirm the "your files go to the host" CLI flow.
      ...(String(name).startsWith('remote-') && {
        remote: true,
        remoteAgentic: (provider as { agentic?: boolean } | undefined)?.agentic === true,
        label: config?.label ?? String(name),
      }),
      ...(providerAccounts.length > 0 && { accounts: providerAccounts }),
      ...(activeAccountId && { activeAccountId }),
    });
  }

  return result;
}
