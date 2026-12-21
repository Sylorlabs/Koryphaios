/**
 * Label helpers for model IDs across Koryphaios.
 *
 * CLI providers encode the signed-in account into the model id
 * (`codex-account:<base64 account>:<model>`), and Freebuff wraps opaque account
 * catalog keys as `freebuff/catalog-<key>`. Those internal routing IDs must
 * never leak into user-facing UI surfaces when a display name is known (or as
 * raw `catalog-*` strings when unresolved).
 */
const ACCOUNT_SCOPED_MODEL = /^[a-z0-9]+-account:[A-Za-z0-9_-]+(?::.*)?$/i;
const ACCOUNT_SCOPED_PREFIX = /^[a-z0-9]+-account:[A-Za-z0-9_-]+:/i;
const FREEBUFF_CATALOG_PREFIX = 'freebuff/catalog-';
const FREEBUFF_OPAQUE_CATALOG_KEY = /^m-[a-z0-9]+$/i;

export interface ProviderModelCatalogLike {
  name: string;
  allAvailableModels?: ReadonlyArray<{
    id: string;
    name?: string;
    apiModelId?: string;
  }>;
}

export function isAccountScopedModelId(model: string): boolean {
  return ACCOUNT_SCOPED_MODEL.test(model);
}

export function stripAccountScopedModelPrefix(model: string): string {
  return model.replace(ACCOUNT_SCOPED_PREFIX, '');
}

/** True when a model ID is a Freebuff internal catalog routing ID (`freebuff/catalog-*`). */
export function isFreebuffCatalogModelId(model: string): boolean {
  const trimmed = model.trim();
  const withoutProvider = trimmed.startsWith('freebuff:') ? trimmed.slice('freebuff:'.length) : trimmed;
  const bare = stripAccountScopedModelPrefix(withoutProvider);
  return bare.startsWith(FREEBUFF_CATALOG_PREFIX);
}

/**
 * Resolve any model ID to its human-readable display name using the loaded
 * provider catalog (matching how the model picker displays models) and never
 * exposing Freebuff's internal `freebuff/catalog-*` routing prefix.
 */
export function resolveModelDisplayNameFromProviders(
  providers: readonly ProviderModelCatalogLike[],
  modelId: string,
  options?: { provider?: string; displayName?: string },
): string {
  const explicitName = options?.displayName?.trim();
  if (explicitName && !isFreebuffCatalogModelId(explicitName)) {
    return explicitName;
  }
  const raw = modelId.trim();
  if (!raw) return '';

  const providerHint = options?.provider?.trim();
  const withoutProvider =
    providerHint && raw.startsWith(`${providerHint}:`)
      ? raw.slice(providerHint.length + 1)
      : raw.startsWith('freebuff:')
        ? raw.slice('freebuff:'.length)
        : raw;
  const bare = stripAccountScopedModelPrefix(withoutProvider);

  const searchProviders = providerHint
    ? [
        ...providers.filter((p) => p.name === providerHint),
        ...providers.filter((p) => p.name !== providerHint),
      ]
    : providers;

  for (const p of searchProviders) {
    const catalog = p.allAvailableModels;
    if (!catalog || catalog.length === 0) continue;
    const hit = catalog.find(
      (m) =>
        m.id === raw ||
        m.apiModelId === raw ||
        m.id === withoutProvider ||
        m.apiModelId === withoutProvider ||
        m.id === bare ||
        m.apiModelId === bare,
    );
    const hitName = hit?.name?.trim();
    if (hitName && !isFreebuffCatalogModelId(hitName)) {
      return hitName;
    }
  }

  if (bare === 'freebuff/cli-default') {
    return 'Freebuff CLI default';
  }
  if (bare.startsWith(FREEBUFF_CATALOG_PREFIX)) {
    const key = bare.slice(FREEBUFF_CATALOG_PREFIX.length);
    if (!key || FREEBUFF_OPAQUE_CATALOG_KEY.test(key)) {
      return 'Freebuff model';
    }
    return key;
  }

  return raw;
}

export function unresolvedModelLabel(providerLabel: string | null, model: string): string {
  if (isAccountScopedModelId(model)) {
    return providerLabel ? `${providerLabel} (disconnected)` : 'Disconnected';
  }
  if (isFreebuffCatalogModelId(model)) {
    return providerLabel ? `${providerLabel} model` : 'Freebuff model';
  }
  return model;
}
