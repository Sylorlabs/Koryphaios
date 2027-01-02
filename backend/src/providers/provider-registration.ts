import { invalidateCustomImageDeclarations } from './custom-image-declarations';
/**
 * Registration seam of the ProviderRegistry.
 *
 * Owns the runtime mutation paths that add or remove non-built-in providers:
 * user-defined custom endpoints (including icon metadata), user-registered
 * ACP agents (`acp:<id>`), and remote providers whose inference is served by
 * another machine's host. Each path keeps the provider map, config map,
 * circuit-breaker state, verification records, and the id marker sets
 * consistent so a half-registered provider can never linger.
 *
 * All state flows through the narrow `ProviderRegistrationHost`; the registry
 * remains the owner of record.
 */

import { providerLog } from '../logger';
import type { ProviderConfig, ProviderName } from '@koryphaios/shared';
import { normalizeCustomProviderBaseUrl } from './custom';
import {
  acpProviderName,
  toAcpAgentProviderConfig,
  toAcpProbeConfig,
  type AcpAgentDefinition,
} from './acp/agent-definitions';
import { type AcpProbeVerdict } from './acp/agent-store';
import { getWireAdapter } from './wire-adapters/registry';
import type { Provider } from './types';
import type { CircuitState, ProviderVerificationRecord } from './provider-registry-types';

/** The narrow slice of registry state the registration seam reads/writes. */
export interface ProviderRegistrationHost {
  providerConfigs: Map<ProviderName, ProviderConfig>;
  providers: Map<ProviderName, Provider>;
  circuitStates: Map<ProviderName, CircuitState>;
  verificationRecords: Map<ProviderName, ProviderVerificationRecord>;
  customProviderIds: Set<ProviderName>;
  acpAgentIds: Set<ProviderName>;
  createProvider(name: ProviderName, config: ProviderConfig): Provider | null;
}

/** Caller-supplied shape for a custom provider registration. */
export interface CustomProviderDefinition {
  id: ProviderName;
  label: string;
  kind?: 'openai' | 'anthropic' | 'gemini';
  adapter?: string;
  baseUrl: string;
  apiKey?: string;
  authToken?: string;
  headers?: Record<string, string>;
  models?: string[];
  catalogDetected?: boolean;
}

/** Register (or update) a user-defined custom provider. Caller persists via getConfigs(). */
export function registerCustomProvider(
  host: ProviderRegistrationHost,
  def: CustomProviderDefinition,
): { success: boolean; error?: string } {
  if (!def.baseUrl?.trim()) return { success: false, error: 'Custom provider requires a base URL' };
  let normalizedBaseUrl: string;
  try {
    normalizedBaseUrl = normalizeCustomProviderBaseUrl(def.baseUrl);
  } catch (error: unknown) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Custom provider endpoint is invalid',
    };
  }
  const catalogDetectedAt = def.catalogDetected ? Date.now() : undefined;
  const previous = host.providerConfigs.get(def.id);
  const providerConfig: ProviderConfig = {
    name: def.id,
    custom: true,
    kind: def.kind ?? 'openai',
    label: def.label,
    baseUrl: normalizedBaseUrl,
    apiKey: def.apiKey?.trim() || undefined,
    authToken: def.authToken?.trim() || undefined,
    headers: def.headers,
    models: def.models,
    selectedModels: def.models ?? [],
    hideModelSelector: false,
    // Persist the catalog confirmation so the provider survives restarts
    // as detected instead of dropping to unconfigured.
    ...(catalogDetectedAt && {
      lastVerifiedAt: catalogDetectedAt,
      lastVerificationScope: 'catalog' as const,
      lastVerificationState: 'detected' as const,
    }),
    ...(previous?.customIcon && { customIcon: previous.customIcon }),
    // Only persist known adapter ids; an unknown one would silently break
    // inference at provider-construction time.
    ...(def.adapter && getWireAdapter(def.adapter) && { adapter: def.adapter }),
    disabled: false,
  };
  invalidateCustomImageDeclarations(providerConfig);
  host.providerConfigs.set(def.id, providerConfig);
  host.customProviderIds.add(def.id);
  const provider = host.createProvider(def.id, providerConfig);
  if (!provider) {
    host.customProviderIds.delete(def.id);
    host.providerConfigs.delete(def.id);
    return { success: false, error: 'Failed to initialize custom provider' };
  }
  host.providers.set(def.id, provider);
  host.circuitStates.delete(def.id);
  if (catalogDetectedAt) {
    host.verificationRecords.set(def.id, {
      state: 'detected',
      checkedAt: catalogDetectedAt,
      scope: 'catalog',
    });
  } else {
    host.verificationRecords.delete(def.id);
  }
  providerLog.info(
    { provider: def.id, kind: providerConfig.kind, adapter: providerConfig.adapter },
    'Custom provider registered',
  );
  return { success: true };
}

/** Merge icon metadata without rebuilding or weakening the provider config. */
export function setCustomProviderIcon(
  host: ProviderRegistrationHost,
  id: ProviderName,
  customIcon: ProviderConfig['customIcon'] | undefined,
): { success: boolean; error?: string } {
  const existing = host.providerConfigs.get(id);
  if (!existing?.custom || !host.customProviderIds.has(id)) {
    return { success: false, error: 'Custom provider not found' };
  }
  host.providerConfigs.set(id, {
    ...existing,
    customIcon,
  });
  return { success: true };
}

/**
 * Register or replace a user-registered ACP agent (`acp:<id>`). The provider
 * config carries the non-secret definition and the stored probe verdict; env
 * values are read from the agent secret store at turn time.
 */
export function registerAcpAgentProvider(
  host: ProviderRegistrationHost,
  def: AcpAgentDefinition,
  verdict?: AcpProbeVerdict,
): void {
  const name = acpProviderName(def.id) as ProviderName;
  const providerConfig: ProviderConfig = {
    name,
    disabled: false,
    acpAgent: toAcpAgentProviderConfig(def, verdict ? toAcpProbeConfig(verdict) : undefined),
  };
  host.providerConfigs.set(name, providerConfig);
  host.acpAgentIds.add(name);
  host.providers.delete(name);
  host.circuitStates.delete(name);
  const provider = host.createProvider(name, providerConfig);
  if (provider) host.providers.set(name, provider);
  providerLog.info({ provider: name, probed: !!verdict?.ok }, 'ACP agent provider registered');
}

/** Remove a user-registered ACP agent provider. */
export function removeAcpAgentProvider(host: ProviderRegistrationHost, id: string): void {
  const name = acpProviderName(id) as ProviderName;
  host.providers.delete(name);
  host.providerConfigs.delete(name);
  host.acpAgentIds.delete(name);
  host.circuitStates.delete(name);
  host.verificationRecords.delete(name);
  providerLog.info({ provider: name }, 'ACP agent provider removed');
}

/** Remove a user-defined custom provider. */
export function removeCustomProvider(host: ProviderRegistrationHost, id: ProviderName): void {
  host.providers.delete(id);
  host.providerConfigs.delete(id);
  host.customProviderIds.delete(id);
  host.circuitStates.delete(id);
  host.verificationRecords.delete(id);
  providerLog.info({ provider: id }, 'Custom provider removed');
}

/** Register a REMOTE provider (inference served by another machine's host).
 *  Appears in the picker like any provider; the manager runs tools locally. */
export function registerRemoteProvider(host: ProviderRegistrationHost, provider: Provider): void {
  const id = provider.name;
  host.providerConfigs.set(id, provider.config);
  host.customProviderIds.add(id);
  host.providers.set(id, provider);
  host.circuitStates.delete(id);
  providerLog.info({ provider: id }, 'Remote provider registered');
}

/** Remove every registered remote provider (id prefix `remote-`). */
export function clearRemoteProviders(host: ProviderRegistrationHost): void {
  for (const id of [...host.customProviderIds]) {
    if (String(id).startsWith('remote-')) removeCustomProvider(host, id);
  }
}
