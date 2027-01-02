/**
 * Shared types for the ProviderRegistry decomposition.
 *
 * The registry's state maps and per-seam result shapes live here so the
 * extracted modules (verification, credentials, status, routing, refresh)
 * can share them without importing `registry.ts` — which would re-create the
 * import cycle these modules were split out to remove.
 */

import type {
  ProviderAccountSummary,
  ProviderAuthMode,
  ProviderConfig,
  ProviderContextWindowControl,
  ProviderName,
  ProviderExecutionCapabilities,
} from '@koryphaios/shared';
import type { LifecycleCapabilities, Provider } from './types';

// Circuit breaker states
export interface CircuitState {
  failures: number;
  lastFailure: number;
  isOpen: boolean;
}

export type ProviderConnectionState = 'verified' | 'detected' | 'unknown' | 'failed';
export type ProviderVerificationScope =
  'credential' | 'account' | 'endpoint' | 'catalog' | 'runtime';

export type ProviderVerificationResult = {
  /** The configuration/probe was accepted. This is not itself a verification verdict. */
  success: boolean;
  /** Omitted successful results are fully verified for backwards compatibility. */
  state?: ProviderConnectionState;
  /** Exact evidence established by this probe. */
  scope?: ProviderVerificationScope;
  error?: string;
  /** Non-fatal qualified-version warning for CLI-backed providers. */
  versionWarning?: string;
};

export interface ProviderVerificationRecord {
  state: ProviderConnectionState;
  checkedAt: number;
  scope: ProviderVerificationScope;
  error?: string;
  /** Non-fatal qualified-version warning for CLI-backed providers. */
  versionWarning?: string;
}

/** The credential/endpoint material a caller may supply to `verifyConnection`. */
export type ProviderConnectionMaterial = {
  apiKey?: string;
  authToken?: string;
  baseUrl?: string;
  deployment?: string;
};

/** Input accepted by `ProviderRegistry.setCredentials`. */
export type ProviderCredentialInput = ProviderConnectionMaterial & {
  awsRegion?: string;
  awsSessionToken?: string;
  selectedModels?: string[];
  hideModelSelector?: boolean;
  contextWindow?: number;
};

export type SetCredentialsOptions = {
  fullCheck?: boolean;
  preferenceOnly?: boolean;
  autoDetected?: boolean;
};

export type SetCredentialsResult = {
  success: boolean;
  error?: string;
  credentialsRetained?: boolean;
};

export type VerifyConnectionOptions = { runtimeCheck?: boolean };

/** One row of `ProviderRegistry.getStatus()`. */
export type ProviderStatusEntry = {
  name: ProviderName;
  enabled: boolean;
  authenticated: boolean;
  adapterAvailable: boolean;
  credentialDetected: boolean;
  connectionState:
    'not_configured' | 'detected' | 'verified' | 'failed' | 'unknown' | 'unavailable';
  verifiedAt?: number;
  /** True when the catalog signature has not changed within the scheduler's
   *  staleness threshold. Visibility only; never a refresh failure. */
  catalogStale?: boolean;
  verificationScope?: ProviderVerificationScope;
  verificationError?: string;
  /** Non-fatal qualified-version warning for CLI-backed providers. */
  versionWarning?: string;
  offlineReason?: string;
  endpointUrl?: string;
  modelCatalogUrl?: string;
  modelDiscoveryHttpStatus?: number;
  models: string[];
  allAvailableModels: ReturnType<Provider['listModels']>;
  modelCatalogAuthoritative?: boolean;
  selectedModels: string[];
  hideModelSelector: boolean;
  /** Selected effective context budget; undefined means the maximum tier. */
  contextWindow?: number;
  /** Real context tiers reported by this provider's live model catalog. */
  contextWindowOptions: number[];
  /** Optional free-form context-window editor contract for adapters that accept
   *  an arbitrary token override. */
  contextWindowRange?: ProviderContextWindowControl;
  /** Where auto-detected connection material came from (env var, AWS, local URL). */
  autoDetectedSource?: string;
  authMode: ProviderAuthMode;
  supportsApiKey: boolean;
  supportsAuthToken: boolean;
  requiresBaseUrl: boolean;
  requiresDeployment?: boolean;
  deploymentName?: string;
  circuitOpen: boolean;
  error?: string;
  extraAuthModes?: Array<{ id: string; label: string; description?: string }>;
  /** Placeholder for base URL input; backend is single source of truth so UI does not hardcode endpoints. */
  baseUrlPlaceholder?: string;
  /** True for user-defined custom providers. */
  custom?: boolean;
  /** Display label for custom providers. */
  label?: string;
  iconPath?: string;
  customIcon?: ProviderConfig['customIcon'];
  deployment?: 'cloud' | 'api' | 'local' | 'hybrid';
  execution?: ProviderExecutionCapabilities;
  /** Read-only lifecycle contract (interrupt, resume, rollback...). Conservative default when the adapter declares none. */
  lifecycle?: LifecycleCapabilities;
  description?: string;
  credentialUrl?: string;
  installCommand?: string;
  /** Accounts available for this provider (saved, OAuth, or CLI profiles). */
  accounts?: ProviderAccountSummary[];
  /** Active/default account ID for this provider. */
  activeAccountId?: string;
};

/** Outcome of one provider's user-requested refresh. `skipped` means the
 *  request was coalesced into an in-flight refresh or hit the cooldown; the UI
 *  treats that as a no-op rather than an error. */
export type ProviderRefreshResult = {
  name: ProviderName;
  skipped?: 'in_flight' | 'cooldown' | 'configuration_changed' | 'catalog_unavailable';
  verification?: ProviderVerificationResult;
  status?: ProviderStatusEntry;
};
