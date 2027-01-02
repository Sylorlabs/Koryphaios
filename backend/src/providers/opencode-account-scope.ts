// Experimental pure account-scope boundary. No discovery, filesystem, process or network access.
import { join, normalize } from 'node:path';
import type { DiscoveredCliAccount } from './cli-accounts';
import type { ModelDef } from '@koryphaios/shared';

type Account = Pick<DiscoveredCliAccount, 'id' | 'provider' | 'source' | 'profileDir' | 'commandOverride' | 'envOverrides' | 'launchCommand' | 'commandArgs'> & { configDir: string };
export interface OpenCodeAccountScope {
  accountId?: string;
  home: string;
  managed: boolean;
  cacheKey: string;
}

/** A selected profile must be represented by the exact same home in discovery and ACP. */
export function resolveOpenCodeScope(
  defaultHome: string,
  accountId: string | undefined,
  selected: Account | null,
): OpenCodeAccountScope | null {
  if (!accountId) return { home: defaultHome, managed: false, cacheKey: JSON.stringify(['default', defaultHome]) };
  if (!selected || selected.id !== accountId || selected.provider !== 'opencode') return null;
  // Custom wrappers/overrides don't share this proven stock HOME contract.
  if (selected.commandOverride || selected.launchCommand || selected.commandArgs?.length || Object.keys(selected.envOverrides ?? {}).length) return null;
  const managed = selected.source === 'cli-managed';
  const home = managed ? selected.profileDir : defaultHome;
  if (!home || !selected.configDir) return null;
  const expected = normalize(join(home, '.local', 'share', 'opencode'));
  // Autodetected alternate profile directories aren't representable by the current HOME-only route.
  // A managed flat auth directory isn't the nested store the ACP child opens, either.
  if (normalize(selected.configDir) !== expected) return null;
  return { accountId, home, managed, cacheKey: JSON.stringify([accountId, selected.source, home, expected]) };
}

/** Explicit model identity is not authority unless present uniquely in this selected scope. */
export function exactScopedModel(rows: readonly ModelDef[], id: string | undefined): ModelDef | undefined {
  const requested = id?.trim();
  if (!requested) return undefined;
  const hits = rows.filter((row) => row.id === requested || row.apiModelId === requested);
  return hits.length === 1 ? hits[0] : undefined;
}

/** Zero is a real catalog value, but missing a single rate is never evidence of free usage. */
export function explicitlyZeroCatalogRates(model: Pick<ModelDef, 'costPerMInputTokens' | 'costPerMOutputTokens'>): boolean {
  return model.costPerMInputTokens === 0 && model.costPerMOutputTokens === 0;
}
