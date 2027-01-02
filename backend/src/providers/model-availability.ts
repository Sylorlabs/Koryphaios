import type { ModelDef, ProviderName } from '@koryphaios/shared';
import { FREEBUFF_CLI_DEFAULT_MODEL_ID } from './freebuff-bundled-catalog';

/** One availability contract for every "is this model enabled" check, shared
 * by the registry, compaction, and provider validation so the backend agrees
 * with the composer picker. */

/** Resolve a caller-supplied id (model id or alias) to its live catalog id. */
export function resolveCatalogModelId(
  catalog: readonly Pick<ModelDef, 'id' | 'aliases'>[],
  modelId: string,
): string | null {
  const match = catalog.find((m) => m.id === modelId || m.aliases?.includes(modelId));
  return match?.id ?? null;
}

/** Freebuff used to persist a CLI policy as its only selection. It never
 * represented an explicit allowlist for the account-owned catalog. */
export function modelSelection(
  name: ProviderName,
  catalog: readonly Pick<ModelDef, 'apiModelId'>[],
  configured: string[] = [],
): string[] {
  return name === 'freebuff' &&
    configured.length === 1 &&
    configured[0] === FREEBUFF_CLI_DEFAULT_MODEL_ID &&
    catalog.some((model) => model.apiModelId?.startsWith('freebuff/catalog-'))
    ? []
    : configured;
}

/** Only an unconfigured or explicitly cleared list enables the full catalog.
 * Losing the last configured model must not grant access to its replacements. */
export function enabledCatalog<T extends Pick<ModelDef, 'id' | 'aliases'>>(
  catalog: readonly T[],
  selectedModels: readonly string[],
): readonly T[] {
  if (!selectedModels.length) return catalog;
  const selected = new Set(selectedModels);
  return catalog.filter(
    (m) => selected.has(m.id) || m.aliases?.some((alias) => selected.has(alias)),
  );
}

export function resolveEnabledModelIds(
  catalog: readonly Pick<ModelDef, 'id' | 'aliases'>[],
  selectedModels: readonly string[],
): string[] {
  return enabledCatalog(catalog, selectedModels).map((model) => model.id);
}

/** Whether `modelId` (id or alias) exists in the live catalog AND is enabled.
 * An empty resolved list always means no models are enabled. */
export function isModelEnabledInCatalog(
  catalog: readonly Pick<ModelDef, 'id' | 'aliases'>[],
  enabledIds: readonly string[],
  modelId: string,
): boolean {
  const resolved = resolveCatalogModelId(catalog, modelId);
  return resolved !== null && enabledIds.includes(resolved);
}
