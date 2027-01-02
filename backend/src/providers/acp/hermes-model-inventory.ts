/**
 * Read-only Hermes picker evidence. No process, auth, cache, network, model
 * setter or new-session initiation lives here. An already approved host must
 * supply the same resolved opaque account/profile generation before and after
 * its existing ACP session/new response. This is not an entitlement or a
 * verified model-selection route. IDs are opaque Hermes provider:model choices.
 */
export interface HermesInventoryScope {
  provider: 'hermes';
  accountId: string;
  profileIdentity: string;
  generation: string;
}
export interface HermesReadOnlyModelInventory {
  scope: Readonly<HermesInventoryScope>;
  source: 'config-options' | 'legacy-models';
  selectionVerified: false;
  reportedModelIds: readonly string[];
  currentModelId: string | null;
  currentModelListed: boolean;
}
type RecordValue = Record<string, unknown>;
const record = (value: unknown): value is RecordValue =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const has = (r: RecordValue, k: string) => Object.prototype.hasOwnProperty.call(r, k);
const opaque = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512 &&
  value.trim() === value && !/[\x00-\x20\x7f]/.test(value);
// Hermes reports qualified IDs, including named custom routes. Do not split
// them into guesses, trim, case-fold, or convert a default/alias into an offer.
const choiceId = (value: unknown): value is string =>
  opaque(value) && /^[A-Za-z0-9][A-Za-z0-9_.+@/-]*(?::[A-Za-z0-9][A-Za-z0-9_.+@/-]*)+$/.test(value);
const scopeToken = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(v);
function validScope(scope: HermesInventoryScope | undefined): scope is HermesInventoryScope {
  return !!scope && scope.provider === 'hermes' && scopeToken(scope.accountId) &&
    scopeToken(scope.profileIdentity) && scopeToken(scope.generation);
}
function sameScope(a: HermesInventoryScope, b: HermesInventoryScope | undefined): boolean {
  return validScope(a) && validScope(b) && a.accountId === b.accountId &&
    a.profileIdentity === b.profileIdentity && a.generation === b.generation;
}
const MAX_MODELS = 5000;
function readRows(rows: unknown, idKey: string): string[] | undefined {
  if (!Array.isArray(rows) || rows.length > MAX_MODELS) return undefined;
  const ids: string[] = [], seen = new Set<string>();
  for (const row of rows) {
    if (!record(row) || !has(row, idKey) || !choiceId(row[idKey])) return undefined;
    const id = row[idKey];
    if (seen.has(id)) return undefined;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}
function result(scope: HermesInventoryScope, source: HermesReadOnlyModelInventory['source'],
  ids: string[] | undefined, current: unknown): HermesReadOnlyModelInventory | undefined {
  if (!ids || !(current === undefined || current === null || choiceId(current))) return undefined;
  const currentModelId = choiceId(current) ? current : null;
  // Installed Hermes can report a configured current model excluded from the
  // available rows (e.g. an empty authoritative account catalog). Preserve
  // that distinction; never insert a synthetic current model in the list.
  return Object.freeze({
    scope: Object.freeze({ provider: 'hermes' as const, accountId: scope.accountId,
      profileIdentity: scope.profileIdentity, generation: scope.generation }),
    source, selectionVerified: false as const,
    reportedModelIds: Object.freeze([...ids]), currentModelId,
    currentModelListed: currentModelId !== null && ids.includes(currentModelId),
  });
}
export function readHermesAcpInventory(response: unknown, expected: HermesInventoryScope,
  current: HermesInventoryScope | undefined): HermesReadOnlyModelInventory | undefined {
  if (!sameScope(expected,current) || !record(response)) return undefined;
  const configs = response.configOptions;
  if (configs != null) {
    if (!Array.isArray(configs) || configs.length > 128 || configs.some(option => !record(option))) return undefined;
    const selectors = configs.filter(option => option.id === 'model' || option.category === 'model');
    // Modern selector always wins. A malformed or duplicate selector is an
    // error, not permission to silently consult the deprecated field.
    if (selectors.length > 1) return undefined;
    if (selectors.length === 1) {
      const selector = selectors[0]!;
      if (selector.type !== 'select') return undefined;
      return result(expected, 'config-options', readRows(selector.options,'value'), selector.currentValue);
    }
  }
  if (!record(response.models) || !has(response.models,'currentModelId')) return undefined;
  return result(expected, 'legacy-models',
    readRows(response.models.availableModels,'modelId'), response.models.currentModelId);
}
