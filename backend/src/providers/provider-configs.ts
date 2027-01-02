// Provider configurations — compatibility view over the canonical manifest.
//
// The provider table itself lives in `shared/src/providers/ProviderManifest.ts`
// (`PROVIDER_MANIFEST`), which is the single source of truth for provider
// identity. This module preserves the historical import path and builds the
// lookup maps the registry, autodetect, and capability routes consume.

import {
  PROVIDER_MANIFEST,
  type ProviderAuthMode,
  type ProviderManifestEntry,
  type ProviderName,
} from '@koryphaios/shared';

export type ProviderConfig = ProviderManifestEntry;

export const PROVIDER_CONFIGS: readonly ProviderConfig[] = PROVIDER_MANIFEST;

// Lookup maps for fast access
export const PROVIDER_CONFIG_MAP = new Map<ProviderName, ProviderConfig>(
  PROVIDER_MANIFEST.map((c) => [c.name, c]),
);

export const PROVIDER_AUTH_MODE_MAP = new Map<ProviderName, ProviderAuthMode>(
  PROVIDER_MANIFEST.map((c) => [c.name, c.authMode]),
);

export const ENV_API_KEY_MAP = new Map<ProviderName, string[]>(
  PROVIDER_MANIFEST.map((c) => [c.name, c.envKeys]),
);

export const ENV_URL_MAP = new Map<ProviderName, string | undefined>(
  PROVIDER_MANIFEST.map((c) => [c.name, c.envUrlKey]),
);

export const ENV_AUTH_TOKEN_MAP = new Map<ProviderName, string | undefined>(
  PROVIDER_MANIFEST.map((c) => [c.name, c.envAuthTokenKey]),
);

export const BASE_URL_MAP = new Map<ProviderName, string>(
  PROVIDER_MANIFEST.map((c) => [c.name, c.baseUrl]),
);
