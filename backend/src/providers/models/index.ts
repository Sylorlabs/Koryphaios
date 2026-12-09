import type { ModelDef, ProviderName } from '@koryphaios/shared';

/**
 * There is intentionally no bundled model catalog.
 *
 * A model may appear only after the authenticated provider, its official CLI,
 * or a user-owned local configuration has reported it.  Guessing a catalog
 * makes unavailable models look selectable and turns discovery failures into
 * lies.
 */
export const MODEL_CATALOG: Record<string, ModelDef> = Object.create(null);

/** A model id alone is not enough to establish its provider or capabilities. */
export function resolveModel(_modelId: string): ModelDef | undefined {
  return undefined;
}

/** Model definitions are provider-scoped and come from live discovery only. */
export function resolveModelForProvider(
  modelId: string,
  provider: ProviderName,
): ModelDef | undefined {
  return liveModelResolver?.(modelId, provider);
}

/** Never use an in-repo list as a discovery fallback. */
export function getModelsForProvider(_providerName: ProviderName): ModelDef[] {
  return [];
}

/**
 * A provider-reported id can be a namespaced path rather than a bare model
 * name (Fireworks: `accounts/fireworks/models/kimi-k3`). The display name is
 * the model's own last path segment; the full id stays on `id`/`apiModelId`
 * and is what every request sends.
 */
export function deriveModelDisplayName(id: string): string {
  const segments = id.split('/').filter((segment) => segment.length > 0);
  return segments.length > 0 ? segments[segments.length - 1] : id;
}

/** Create a conservative definition for an ID reported by a real provider. */
export function createGenericModel(id: string, provider: ProviderName): ModelDef {
  return {
    id,
    name: deriveModelDisplayName(id),
    provider,
    contextWindow: 0,
    maxOutputTokens: 4_096,
    costPerMInputTokens: 0,
    costPerMOutputTokens: 0,
    canReason: false,
    supportsAttachments: false,
    supportsStreaming: true,
    isGeneric: true,
  };
}

type LiveModelResolver = (modelId: string, provider: ProviderName) => ModelDef | undefined;
let liveModelResolver: LiveModelResolver | null = null;

export function registerLiveModelResolver(resolver: LiveModelResolver): void {
  liveModelResolver = resolver;
}

function hasUsableContext(model: ModelDef | undefined): boolean {
  return !!model && Number.isFinite(model.contextWindow) && model.contextWindow >= 1024;
}

/** Return context only when the connected provider actually reported it. */
export function resolveTrustedContextWindow(
  modelId: string,
  provider: ProviderName,
): {
  contextWindow?: number;
  contextKnown: boolean;
  contextSource?: 'live';
} {
  const live = liveModelResolver?.(modelId, provider);
  if (live?.contextVerified && hasUsableContext(live)) {
    return { contextWindow: live.contextWindow, contextKnown: true, contextSource: 'live' };
  }
  return { contextKnown: false };
}

/**
 * Layer a user-selected session budget on top of the provider-verified
 * window. Fail closed: an override is honored only when it is a positive
 * safe integer and the trusted window is known and at least as large —
 * an unknown window or an oversized budget falls back to the trusted
 * result unchanged instead of guessing. The client-side session budget is
 * never an API request parameter.
 */
export function applyContextWindowOverride(
  trusted: {
    contextWindow?: number;
    contextKnown: boolean;
    contextSource?: 'live';
  },
  override: number | undefined,
): {
  contextWindow?: number;
  contextKnown: boolean;
  contextSource?: 'live';
} {
  if (
    typeof override === 'number' &&
    Number.isSafeInteger(override) &&
    override > 0 &&
    trusted.contextKnown &&
    typeof trusted.contextWindow === 'number' &&
    override <= trusted.contextWindow
  ) {
    return { contextWindow: override, contextKnown: true, contextSource: 'live' };
  }
  return trusted;
}

/** Model substitution is unsafe without a provider-reported alternative. */
export function findAlternativeModel(_failedModelId: string): ModelDef | undefined {
  return undefined;
}

/** Legacy status must be reported by the provider, not inferred from a stale list. */
export function isLegacyModel(_modelOrId: string | ModelDef): boolean {
  return false;
}

/** Automatic routing uses models from ProviderRegistry status, never a catalog. */
export function getNonLegacyModels(): ModelDef[] {
  return [];
}
