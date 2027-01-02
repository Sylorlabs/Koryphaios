/**
 * Refresh seam of the ProviderRegistry.
 *
 * Owns catalog and provider refresh: the all-provider fan-out
 * (`refreshModelCatalogsInternal` — HTTP catalogs parallel, subprocess-backed
 * CLI catalogs serial so one manual refresh never launches a dozen CLI
 * processes), the scheduler-facing target list, the single-provider catalog
 * refresh, the user-requested per-provider re-verify (coalesced and
 * cooldown-limited), and the force-refresh of a provider instance from its
 * stored config.
 *
 * All state flows through the narrow `ProviderRefreshHost`; the registry
 * remains the owner of record.
 */

import type { ProviderConfig, ProviderName } from '@koryphaios/shared';
import { serverLog } from '../logger';
import { catalogRefreshTier, getCatalogRefreshScheduler } from './catalog-refresh';
import type { Provider } from './types';
import { unavailableProviderReason } from './provider-taxonomy';
import { capabilityScope } from './model-capability-catalog';
import type {
  CircuitState,
  ProviderRefreshResult,
  ProviderStatusEntry,
  ProviderVerificationRecord,
  ProviderVerificationResult,
} from './provider-registry-types';

/**
 * Minimum gap between two manual provider refreshes. A CLI-backed verify
 * spawns a subprocess; without the cooldown a held-down refresh button would
 * queue them up.
 */
const MANUAL_PROVIDER_REFRESH_COOLDOWN_MS = 10_000;

/** The narrow slice of registry state the refresh seam reads/writes. */
export interface ProviderRefreshHost {
  providers: Map<ProviderName, Provider>;
  providerConfigs: Map<ProviderName, ProviderConfig>;
  customProviderIds: Set<ProviderName>;
  verificationRecords: Map<ProviderName, ProviderVerificationRecord>;
  circuitStates: Map<ProviderName, CircuitState>;
  providerRefreshInFlight: Map<ProviderName, Promise<ProviderRefreshResult>>;
  providerRefreshLastAt: Map<ProviderName, number>;
  visibleProviderNames(): ProviderName[];
  isCircuitOpen(name: ProviderName): boolean;
  createProvider(name: ProviderName, config: ProviderConfig): Provider | null;
  clearKeyInvalid?(name: ProviderName): void;
  verifyConnection(
    name: ProviderName,
    credentials?: { apiKey?: string; authToken?: string; baseUrl?: string; deployment?: string },
    options?: { runtimeCheck?: boolean },
  ): Promise<ProviderVerificationResult>;
  getStatus(): ProviderStatusEntry[];
}

export async function refreshModelCatalogsInternal(host: ProviderRefreshHost): Promise<void> {
  const refreshes: Promise<unknown>[] = [];
  // Subprocess-backed catalogs are refreshed one at a time. Fanning these out
  // together started every installed CLI at once — a single manual refresh
  // could launch a dozen processes on the user's machine, each with its own
  // multi-second probe timeout. Cheap HTTP catalogs stay fully parallel, since
  // one GET each cannot exhaust the machine.
  const cliBacked: Provider[] = [];
  const names = host.visibleProviderNames();

  for (const name of names) {
    if (unavailableProviderReason(name)) continue;
    const provider = host.providers.get(name);
    const config = host.providerConfigs.get(name);
    const isEnabled = config ? !config.disabled : false;
    if (!provider || !isEnabled) continue;

    // A forced status request probes custom-provider credentials immediately
    // before refreshing catalogs. If that probe failed, a second /models call
    // cannot add information and only repeats the rejected credential. The
    // next explicit verification remains free to retry this provider.
    const isCustom = config?.custom === true || host.customProviderIds.has(name);
    if (isCustom && host.verificationRecords.get(name)?.state === 'failed') continue;

    if (catalogRefreshTier(name) === 'cli') {
      cliBacked.push(provider);
      continue;
    }
    try {
      const result = provider.refreshModels?.(true);
      if (result && typeof (result as Promise<unknown>).then === 'function') {
        refreshes.push(result);
      }
    } catch (err: unknown) {
      serverLog.debug(
        { err: err instanceof Error ? err.message : String(err) },
        'Provider model refresh failed (non-fatal)',
      );
      // Refresh failures are non-fatal here; provider status can still render
      // with cached/fallback models and users can retry manually from settings.
    }
  }

  if (refreshes.length > 0) {
    await Promise.allSettled(refreshes);
  }

  for (const provider of cliBacked) {
    try {
      await provider.refreshModels?.(true);
    } catch (err: unknown) {
      serverLog.debug(
        { err: err instanceof Error ? err.message : String(err), provider: provider.name },
        'CLI provider catalog refresh failed (non-fatal)',
      );
    }
  }

  // A manual refresh already paid for the catalogs it covered. Tell the
  // adaptive scheduler so it does not immediately repeat the same work.
  getCatalogRefreshScheduler()?.noteManualRefresh();
}

/**
 * Providers a background catalog refresh may poll: enabled, runnable, and
 * actually exposing a discovery hook. Providers with no `refreshModels` hook
 * serve a fixed list and must never appear here.
 */
export function listModelCatalogRefreshTargets(host: ProviderRefreshHost): Provider[] {
  const targets: Provider[] = [];
  for (const provider of host.providers.values()) {
    if (unavailableProviderReason(provider.name)) continue;
    const config = host.providerConfigs.get(provider.name);
    if (!config || config.disabled) continue;
    if (typeof provider.refreshModels !== 'function') continue;
    if (!provider.isAvailable()) continue;
    // Same reasoning as refreshModelCatalogsInternal: a custom provider whose
    // credential probe failed gains nothing from another /models attempt.
    const isCustom = config.custom === true || host.customProviderIds.has(provider.name);
    if (isCustom && host.verificationRecords.get(provider.name)?.state === 'failed') continue;
    if (host.isCircuitOpen(provider.name)) continue;
    targets.push(provider);
  }
  return targets;
}

/**
 * Refresh one provider's model catalog. Single-provider counterpart to
 * `refreshModelCatalogs`, used by the adaptive background scheduler so each
 * provider can run on its own cadence. Failures stay non-fatal.
 */
export async function refreshModelCatalog(
  host: ProviderRefreshHost,
  name: ProviderName,
): Promise<void> {
  if (unavailableProviderReason(name)) return;
  const provider = host.providers.get(name);
  if (!provider) return;
  try {
    const result = provider.refreshModels?.(true);
    if (result && typeof (result as Promise<unknown>).then === 'function') {
      await result;
    }
  } catch (err: unknown) {
    serverLog.debug(
      { provider: name, err: err instanceof Error ? err.message : String(err) },
      'Provider model refresh failed (non-fatal)',
    );
  }
}

/**
 * One provider's user-requested refresh: re-check it with the provider and
 * reload its model catalog.
 *
 * This is the per-provider counterpart to the all-provider paths, and it is
 * deliberately cheap by default: `verifyConnection` performs a real
 * configuration/catalog probe against the provider, which is enough to
 * confirm the credential still works. `runtimeCheck` additionally spends a
 * real generation, which is opt-in because it costs tokens.
 *
 * Coalesced per provider and rate-limited, because a CLI-backed refresh spawns
 * a subprocess and a held-down button would otherwise queue them up.
 */
export type ProviderRefreshOptions = { runtimeCheck?: boolean; now?: number;
  catalogOnly?: boolean; expectedAccountId?: string | null; expectedImageRevision?: string | null };

/** Explicit Studio catalog refresh. Capture the actual adapter/config before
 * any await and never re-verify credentials or use a different account. */
const scopedCatalogRuns = new WeakSet<Promise<ProviderRefreshResult>>();

async function refreshScopedCatalog(
  host: ProviderRefreshHost, name: ProviderName, options: ProviderRefreshOptions,
): Promise<ProviderRefreshResult> {
  const config = host.providerConfigs.get(name);
  const adapter = host.providers.get(name);
  if (unavailableProviderReason(name) || !config || config.disabled || !adapter ||
      options.expectedAccountId === undefined ||
      (config.activeAccountId ?? null) !== options.expectedAccountId ||
      (config.custom && (options.expectedImageRevision === undefined ||
        (config.customImageConnectionRevision ?? null) !== options.expectedImageRevision)))
    return { name, skipped: 'configuration_changed' };
  if (options.runtimeCheck) return { name, skipped: 'catalog_unavailable' };
  const scope = capabilityScope(config);
  if (capabilityScope(adapter.config) !== scope) return { name, skipped: 'configuration_changed' };
  const revision = config.customImageConnectionRevision ?? null;
  const isCurrent = () => host.providerConfigs.get(name) === config &&
    host.providers.get(name) === adapter && capabilityScope(config) === scope &&
    capabilityScope(adapter.config) === scope && (config.customImageConnectionRevision ?? null) === revision;
  if (host.providerRefreshInFlight.has(name)) return { name, skipped: 'in_flight' };
  const now = options.now ?? Date.now();
  const last = host.providerRefreshLastAt.get(name) ?? 0;
  if (last > 0 && now - last < MANUAL_PROVIDER_REFRESH_COOLDOWN_MS)
    return { name, skipped: 'cooldown' };
  const refreshImageCapabilityCatalog = adapter.refreshImageCapabilityCatalog;
  if (!refreshImageCapabilityCatalog) return { name, skipped: 'catalog_unavailable' };
  host.providerRefreshLastAt.set(name, now);
  const run = (async (): Promise<ProviderRefreshResult> => {
    if (!isCurrent()) return { name, skipped: 'configuration_changed' };
    let fresh: boolean;
    try { fresh = await refreshImageCapabilityCatalog.call(adapter); }
    catch { return { name, skipped: isCurrent() ? 'catalog_unavailable' : 'configuration_changed' }; }
    if (!isCurrent()) return { name, skipped: 'configuration_changed' };
    if (!fresh) return { name, skipped: 'catalog_unavailable' };
    getCatalogRefreshScheduler()?.noteManualRefresh();
    // Studio explicitly reloads only its image list. Avoid fleet-wide status
    // calculation/broadcast (which can itself read other model catalogs).
    return isCurrent() ? { name } : { name, skipped: 'configuration_changed' };
  })().finally(() => { host.providerRefreshInFlight.delete(name); });
  scopedCatalogRuns.add(run);
  host.providerRefreshInFlight.set(name, run);
  return run;
}

export async function refreshProviderAndVerify(
  host: ProviderRefreshHost,
  name: ProviderName,
  options: ProviderRefreshOptions = {},
): Promise<ProviderRefreshResult> {
  if (options.catalogOnly) return refreshScopedCatalog(host, name, options);
  const existing = host.providerRefreshInFlight.get(name);
  if (existing) return scopedCatalogRuns.has(existing) ? { name, skipped: "in_flight" } : existing;

  // One clock for both the check and the recorded timestamp. Reading the wall
  // clock again at completion made the two disagree, so a caller supplying an
  // injected clock could be refused by a cooldown it never entered.
  const now = options.now ?? Date.now();
  const last = host.providerRefreshLastAt.get(name) ?? 0;
  if (last > 0 && now - last < MANUAL_PROVIDER_REFRESH_COOLDOWN_MS) {
    return { skipped: 'cooldown', name };
  }
  host.providerRefreshLastAt.set(name, now);

  const run = (async (): Promise<ProviderRefreshResult> => {
    // A previously open circuit would otherwise block the very probe the user
    // asked for.
    host.circuitStates.delete(name);
    host.clearKeyInvalid?.(name);

    let verification: ProviderVerificationResult | undefined;
    try {
      verification = await host.verifyConnection(name, undefined, {
        runtimeCheck: options.runtimeCheck === true,
      });
    } catch (err: unknown) {
      verification = {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    // Refresh regardless of the verification verdict: a provider can be
    // reachable for its catalog while the credential probe failed, and the
    // user explicitly asked for fresh lists.
    await refreshModelCatalog(host, name);
    // Stop the background scheduler from immediately repeating this work.
    getCatalogRefreshScheduler()?.noteManualRefresh();

    const status = host.getStatus().find((entry) => entry.name === name);
    return { name, verification, status };
  })().finally(() => {
    host.providerRefreshInFlight.delete(name);
  });

  host.providerRefreshInFlight.set(name, run);
  return run;
}

/** Force-refresh a provider instance from current stored config. */
export function refreshProviderInstance(
  host: ProviderRefreshHost,
  name: ProviderName,
): { success: boolean; error?: string } {
  const reason = unavailableProviderReason(name);
  if (reason) return { success: false, error: reason };
  const config = host.providerConfigs.get(name);
  if (!config) return { success: false, error: 'Provider config not found' };
  try {
    const provider = host.createProvider(name, config);
    if (!provider) return { success: false, error: 'Failed to initialize provider' };
    host.providers.set(name, provider);
    host.circuitStates.delete(name); // Reset circuit breaker on refresh
    return { success: true };
  } catch (err: unknown) {
    return { success: false, error: 'Provider refresh could not be initialized.' };
  }
}
