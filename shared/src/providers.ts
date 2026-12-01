// Provider Definitions — identity is derived from the canonical manifest in
// providers/ProviderManifest.ts. This module additionally declares provider
// auth modes, env-var fallbacks, model metadata, and retirement handling.

import {
  PROVIDER_MANIFEST,
  RESERVED_PROVIDER_NAMES,
  type ProviderAuthMode,
} from './providers/ProviderManifest';
import { ProviderName } from './providers/ProviderNames';

export { ProviderName };
export { getAllProviderNames, isValidProvider } from './providers/ProviderNames';
export type { ProviderAuthMode };

const implementedEntries = PROVIDER_MANIFEST.filter(
  (entry) => !RESERVED_PROVIDER_NAMES.has(entry.name),
);

/**
 * Providers with a runtime path in this build: a dedicated adapter, the
 * generic OpenAI-compatible fallback, a CLI harness, or a dedicated
 * capability adapter. Derived from the manifest minus `RESERVED_PROVIDER_NAMES`
 * (known ids held for catalog/config parity with no runtime path yet).
 */
export const IMPLEMENTED_PROVIDERS: ProviderName[] = implementedEntries.map(
  (entry) => entry.name,
);

/**
 * Built-in providers that have shut down and been removed. A persisted entry
 * for one of these is dropped at config load instead of failing validation, so
 * an upgrade cannot leave the app unbootable because of a dead provider.
 */
export const RETIRED_PROVIDER_NAMES: ReadonlySet<string> = new Set(['vyceai', 'gemini-cli']);

export type ModelTier = 'flagship' | 'fast' | 'cheap' | 'reasoning';

export interface ModelDef {
  id: string;
  name: string;
  provider: ProviderName;
  /** Model ID sent to the API. Defaults to `id` if omitted. */
  apiModelId?: string;
  contextWindow: number;
  maxOutputTokens: number;
  costPerMInputTokens?: number;
  costPerMOutputTokens?: number;
  costPerMInputCached?: number;
  costPerMOutputCached?: number;
  /** Vendor-reported numeric quota factor (e.g. 100MillionSeek's
   *  `quota_multiplier`). Kept as reported; never converted into a price. */
  quotaMultiplier?: number;
  canReason?: boolean;
  supportsAttachments?: boolean;
  supportsStreaming?: boolean;
  tier?: ModelTier;
  isGeneric?: boolean;
  /** Whether this model is deprecated and should not be used for new sessions */
  deprecated?: boolean;
  /** For alias-based CLI models: the real resolved model ID (e.g. 'claude-opus-4-8' for alias 'opus') */
  realModelId?: string;
  vision?: boolean;
  functionCall?: boolean;
  contextVerified?: boolean;
}

export interface ProviderConfig {
  name: ProviderName;
  apiKey?: string;
  authToken?: string;
  baseUrl?: string;
  disabled: boolean;
  /** List of model IDs enabled by the user. If empty or undefined, all are enabled. */
  selectedModels?: string[];
  /** Whether to skip the model selection dialog in the future. */
  hideModelSelector?: boolean;
  lastVerifiedAt?: number;
  lastVerificationScope?: 'credential' | 'account' | 'endpoint' | 'catalog' | 'runtime';
  headers?: Record<string, string>;
  /** Explicit provider deployment identifier; never inferred from a base-model catalog. */
  deployment?: string;
}

/** Maps provider names to their authentication modes — derived from the
 * canonical manifest's `authMode` field. Covers exactly the implemented set. */
export const PROVIDER_AUTH_MODES: Record<ProviderName, ProviderAuthMode> = Object.fromEntries(
  implementedEntries.map((entry) => [entry.name, entry.authMode]),
);

/** Environment variable mappings for providers — derived from the canonical
 * manifest's `envKeys`/`envUrlKey`/`envAuthTokenKey` fields. Covers exactly the
 * implemented set; the first `envKeys` entry is the documented apiKey var. */
export const PROVIDER_ENV_VARS: Record<
  ProviderName,
  { apiKey?: string; baseUrl?: string; authToken?: string }
> = Object.fromEntries(
  implementedEntries
    .map((entry) => [
      entry.name,
      {
        apiKey: entry.envKeys[0],
        baseUrl: entry.envUrlKey,
        authToken: entry.envAuthTokenKey,
      },
    ])
    .filter(([, vars]) =>
      Object.values(vars as Record<string, string | undefined>).some(Boolean),
    ),
);
