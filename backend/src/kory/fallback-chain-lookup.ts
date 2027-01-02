/**
 * Route-side view of a fallback chain: the live provider registry answers
 * whether each step can run, and the steps are described for the UI.
 *
 * Model ids come from the provider status projection the model picker
 * renders (ProviderRegistry.getStatus()), not from a raw listModels()
 * read. The picker and the fallback validator must agree on what is
 * pickable: status applies enabled-model filtering, the last-reported
 * catalog memory, and definitive-failure clearing on top of the raw
 * adapter list, so a raw read both offered models the picker hides and
 * rejected models the picker had just offered.
 */

import type { FallbackChain, ProviderName } from '@koryphaios/shared';
import { getContext } from '../context';
import { modelSelection, resolveEnabledModelIds } from '../providers/model-availability';
import type { Provider } from '../providers/types';
import type { ProviderStatusEntry } from '../providers/provider-registry-types';
import { UNSUPPORTED_CHAT_PROVIDER_NAMES } from '../providers/registry';
import {
  describeFallbackStep,
  type FallbackProviderLookup,
  type FallbackStepStatus,
} from './fallback-chain-check';

/** The slice of the provider registry the fallback lookup reads. */
export interface FallbackRegistryLike {
  get(name: ProviderName): Provider | undefined;
  getStatus(): ProviderStatusEntry[];
}

/** The status fields that decide which models a picker may offer. */
export type PickerVisibleStatusEntry = Pick<
  ProviderStatusEntry,
  'enabled' | 'adapterAvailable' | 'models' | 'allAvailableModels'
> & Partial<Pick<ProviderStatusEntry, 'selectedModels' | 'modelCatalogAuthoritative'>>;

/**
 * Model ids the model picker can offer for one provider status row,
 * mirroring buildModelPickerOptions on the frontend: a disabled or
 * unavailable provider offers nothing, a rich catalog is intersected with
 * the enabled ids (legacy rows may omit the selection), and a
 * bare provider offers its enabled ids directly.
 */
export function pickerVisibleModelIds(entry: PickerVisibleStatusEntry): string[] {
  if (!entry.enabled || !entry.adapterAvailable) return [];
  if (entry.allAvailableModels.length > 0) {
    const enabledIds = new Set(entry.models);
    const legacy = !enabledIds.size && !entry.selectedModels?.length && !entry.modelCatalogAuthoritative;
    return entry.allAvailableModels
      .filter((model) => legacy || enabledIds.has(model.id))
      .map((model) => model.id);
  }
  return [...entry.models];
}

/**
 * Build the fallback lookup over a registry. The status projection is
 * assembled once per lookup instance and shared by every step, so a save
 * validates and describes against one consistent picker snapshot. When
 * status assembly fails, or a provider has no status row, the lookup
 * falls back to the raw adapter read.
 */
export function buildFallbackLookup(registry: FallbackRegistryLike): FallbackProviderLookup {
  let statusByName: Map<string, ProviderStatusEntry> | undefined;
  let statusUnavailable = false;

  const statusEntry = (name: string): ProviderStatusEntry | undefined => {
    if (!statusByName && !statusUnavailable) {
      try {
        statusByName = new Map(registry.getStatus().map((entry) => [entry.name, entry]));
      } catch {
        statusUnavailable = true;
      }
    }
    return statusByName?.get(name);
  };

  return {
    isChatProvider: (name) =>
      !UNSUPPORTED_CHAT_PROVIDER_NAMES.has(name as ProviderName) &&
      registry.get(name as ProviderName) !== undefined,
    isConnected: (name) => {
      const entry = statusEntry(name);
      if (entry) return entry.enabled && entry.adapterAvailable;
      return registry.get(name as ProviderName)?.isAvailable() === true;
    },
    listModelIds: (name) => {
      const entry = statusEntry(name);
      if (entry) return pickerVisibleModelIds(entry);
      const provider = registry.get(name as ProviderName);
      if (!provider) return undefined;
      const catalog = provider.listModels();
      const selected = modelSelection(provider.name, catalog, provider.config?.selectedModels);
      return resolveEnabledModelIds(catalog, selected);
    },
  };
}

/** The fallback lookup over the live provider registry. */
export function runtimeFallbackLookup(): FallbackProviderLookup {
  return buildFallbackLookup(getContext().providers);
}

/** A saved chain plus the live status of each of its steps. */
export function describeFallbackChain(chain: FallbackChain, lookup: FallbackProviderLookup) {
  const stepStatuses: FallbackStepStatus[] = chain.steps.map((step) =>
    describeFallbackStep(step, lookup),
  );
  return { ...chain, stepStatuses };
}
