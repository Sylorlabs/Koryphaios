import { statSync } from 'node:fs';
import { join } from 'node:path';
import { withFreebuffAuthToken } from './freebuff-credentials';
import {
  FREEBUFF_CATALOG_MODEL_PREFIX,
  freebuffCatalogKeyFromModelId,
  type FreebuffBundledModel,
} from './freebuff-bundled-catalog';
import {
  resolveOpenRouterModelPricing,
  type OpenRouterModelPricing,
  type OpenRouterPricingCatalog,
} from './openrouter-pricing';

export interface FreebuffAccountModel extends FreebuffBundledModel {
  /** Backend-only evidence for root-model verification. Never serialize to ModelDef or logs. */
  handle: string;
  /** Digests of this row's legacy model ids — the CLI's own catalog→price join. Backend-only. */
  legacyDigests?: string[];
  /** The installed CLI's own compaction window (`compaction.maxContextLength`).
   *  Its new-message limit uses this value before the advertised window. */
  compactionMaxContextLength?: number;
}
export interface FreebuffAccountCatalog {
  models: FreebuffAccountModel[];
  refreshAt: number;
}

export interface FreebuffCatalogMetadata {
  displayName: string;
  legacyDigests?: string[];
  /** Legacy model id joined via legacyDigests (never the opaque handle). */
  legacyId?: string;
}

const FREEBUFF_ACCOUNT_PREFIX = 'freebuff-account:';
const knownCatalogModels = new Map<string, FreebuffCatalogMetadata>();
const openRouterDigestCache = new WeakMap<
  OpenRouterPricingCatalog,
  Map<string, OpenRouterModelPricing>
>();

/** Strip `freebuff-account:<b64>:` when present so catalog lookups match bare model ids. */
export function stripFreebuffAccountPrefix(modelId: string): string {
  if (!modelId.startsWith(FREEBUFF_ACCOUNT_PREFIX)) return modelId;
  const rest = modelId.slice(FREEBUFF_ACCOUNT_PREFIX.length);
  const sep = rest.indexOf(':');
  return sep > 0 ? rest.slice(sep + 1) : modelId;
}

/** The CLI's own catalog-row↔legacy-id join, ported from the bundled client:
 * dual FNV-1a-32 digests of `freebuff-legacy-model:<legacyId>`, high lane
 * (16777619) then low lane (1540483477), each hex-padded to 8 chars. Catalog
 * `legacyDigests` entries are exactly this digest, so hashing each price-key
 * yields the authoritative row→price mapping the picker uses. */
export function freebuffLegacyModelDigest(legacyId: string): string {
  let hi = 2_166_136_261;
  let lo = 1_523_705_862;
  const input = `freebuff-legacy-model:${legacyId}`;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    hi = Math.imul(hi ^ code, 16_777_619) >>> 0;
    lo = Math.imul(lo ^ code, 1_540_483_477) >>> 0;
  }
  return hi.toString(16).padStart(8, '0') + lo.toString(16).padStart(8, '0');
}

/** Record display name and legacy join hints for a Freebuff catalog model. */
export function recordFreebuffCatalogMetadata(
  modelId: string,
  meta: FreebuffCatalogMetadata,
): void {
  const key = stripFreebuffAccountPrefix(modelId);
  if (!key) return;
  const existing = knownCatalogModels.get(key);
  const mergedDigests = meta.legacyDigests?.length ? [...meta.legacyDigests] : existing?.legacyDigests;
  const mergedLegacyId = meta.legacyId ?? existing?.legacyId;
  const displayName = meta.displayName.trim() || existing?.displayName || '';
  if (!displayName) return;
  knownCatalogModels.set(key, {
    displayName,
    ...(mergedDigests?.length ? { legacyDigests: mergedDigests } : {}),
    ...(mergedLegacyId ? { legacyId: mergedLegacyId } : {}),
  });
}

/** Read cached metadata for a Freebuff catalog model id. */
export function getFreebuffCatalogMetadata(modelId: string): FreebuffCatalogMetadata | undefined {
  return knownCatalogModels.get(stripFreebuffAccountPrefix(modelId));
}

/** Read the human-readable display name for a Freebuff catalog model id, if known. */
export function getFreebuffModelDisplayName(modelId: string): string | undefined {
  return getFreebuffCatalogMetadata(modelId)?.displayName;
}

function openRouterDigestIndex(
  catalog: OpenRouterPricingCatalog,
): Map<string, OpenRouterModelPricing> {
  const cached = openRouterDigestCache.get(catalog);
  if (cached) return cached;
  const index = new Map<string, OpenRouterModelPricing>();
  for (const model of catalog.models.values()) {
    index.set(freebuffLegacyModelDigest(model.id), model);
    if (model.canonicalSlug) {
      const slugDigest = freebuffLegacyModelDigest(model.canonicalSlug);
      if (!index.has(slugDigest)) index.set(slugDigest, model);
    }
  }
  openRouterDigestCache.set(catalog, index);
  return index;
}

/** Strip multi-account suffix (` (Primary)`) when deriving a base display name. */
function baseFreebuffDisplayName(name: string): string {
  return name.replace(/\s+\([^)]+\)\s*$/, '').trim();
}

/**
 * Resolve a Freebuff model id (including `freebuff/catalog-*`) to an official
 * OpenRouter pricing row. Uses deterministic legacyDigests first, then a
 * digest-joined legacy id, then unique display-name resolution (optionally
 * stripping Freebuff's Fast/Slow speed-tier suffix). Never uses opaque handles
 * and never guesses when ambiguous.
 */
export function resolveFreebuffOpenRouterPricing(
  catalog: OpenRouterPricingCatalog,
  modelId: string,
  displayNameOverride?: string,
): OpenRouterModelPricing | null {
  const bareId = stripFreebuffAccountPrefix(modelId);
  const direct = resolveOpenRouterModelPricing(catalog, bareId);
  if (direct) return direct;

  const meta = knownCatalogModels.get(bareId);
  if (meta?.legacyDigests?.length) {
    const digestIndex = openRouterDigestIndex(catalog);
    for (const digest of meta.legacyDigests) {
      const hit = digestIndex.get(digest);
      if (hit) return hit;
    }
  }

  if (meta?.legacyId) {
    const byLegacyId = resolveOpenRouterModelPricing(catalog, meta.legacyId);
    if (byLegacyId) return byLegacyId;
  }

  const rawName = displayNameOverride ?? meta?.displayName;
  if (rawName) {
    const baseName = baseFreebuffDisplayName(rawName);
    if (baseName) {
      const byName = resolveOpenRouterModelPricing(catalog, baseName);
      if (byName) return byName;
      const withoutTier = baseName.replace(/\s+(?:fast|slow)$/i, '').trim();
      if (withoutTier && withoutTier !== baseName) {
        const byBaseTier = resolveOpenRouterModelPricing(catalog, withoutTier);
        if (byBaseTier) return byBaseTier;
      }
    }
  }

  return null;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function text(value: unknown, max = 256): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= max &&
    !/[\x00-\x1f\x7f]/.test(value)
  );
}
function timestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** Native 0.2.16 protocol 1. Only account-accessible, already-open picker rows
 * become selectable models. Capabilities come from these rows, never names or
 * bundled fallbacks. Extra account data and catalog fetch IDs are discarded. */
export function parseFreebuffAccountCatalog(value: unknown): FreebuffAccountCatalog {
  const invalid = () => new Error('Freebuff returned an invalid account model catalog');
  if (
    !record(value) ||
    value.protocol !== 1 ||
    !text(value.version) ||
    !timestamp(value.issuedAt) ||
    !timestamp(value.refreshAt) ||
    !Array.isArray(value.rows) ||
    value.rows.length > 512
  )
    throw invalid();
  const keys = new Set<string>();
  const models: FreebuffAccountModel[] = [];
  for (const row of value.rows) {
    if (
      !record(row) ||
      !text(row.key, 64) ||
      !freebuffCatalogKeyFromModelId(`${FREEBUFF_CATALOG_MODEL_PREFIX}${row.key}`) ||
      keys.has(row.key) ||
      !text(row.handle, 4096) ||
      !text(row.displayName) ||
      typeof row.multimodal !== 'boolean' ||
      !['open', 'locked'].includes(String(row.access)) ||
      typeof row.sortOrder !== 'number' ||
      !Number.isFinite(row.sortOrder) ||
      (row.opensAt !== undefined && !timestamp(row.opensAt)) ||
      (row.contextWindow !== undefined &&
        (!Number.isSafeInteger(row.contextWindow) || Number(row.contextWindow) <= 0)) ||
      (row.efforts !== undefined &&
        (!Array.isArray(row.efforts) ||
          row.efforts.length > 16 ||
          row.efforts.some((effort) => !text(effort, 32)))) ||
      (row.reasoningEffort !== undefined && !text(row.reasoningEffort, 32)) ||
      (row.legacyDigests !== undefined &&
        (!Array.isArray(row.legacyDigests) ||
          row.legacyDigests.length > 8 ||
          row.legacyDigests.some((digest) => !text(digest, 32)))) ||
      (row.compaction !== undefined &&
        (!record(row.compaction) ||
          (row.compaction.maxContextLength !== undefined &&
            (!Number.isSafeInteger(row.compaction.maxContextLength) ||
              Number(row.compaction.maxContextLength) <= 0))))
    )
      throw invalid();
    keys.add(row.key);
    // Matches the CLI's cY filter: opensAt is compared with the catalog's issuedAt.
    if (row.access !== 'open' || (typeof row.opensAt === 'number' && row.opensAt > value.issuedAt))
      continue;
    const compactionMaxContextLength =
      record(row.compaction) && typeof row.compaction.maxContextLength === 'number'
        ? row.compaction.maxContextLength
        : undefined;
    // Slow-tier rows omit contextWindow entirely; their compaction contract's
    // maxContextLength is the provider-reported operative limit and is the only
    // context figure the account sends for them.
    const contextWindow =
      typeof row.contextWindow === 'number' ? row.contextWindow : compactionMaxContextLength;
    const model: FreebuffAccountModel = {
      id: `${FREEBUFF_CATALOG_MODEL_PREFIX}${row.key}`,
      name: row.displayName,
      handle: row.handle,
      multimodal: row.multimodal,
      // Digests of this row's legacy model ids — the CLI's own join from
      // catalog row to the legacy-keyed price table. Backend-only evidence,
      // never serialized to the client.
      ...(Array.isArray(row.legacyDigests) && row.legacyDigests.length
        ? { legacyDigests: [...row.legacyDigests] as string[] }
        : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(compactionMaxContextLength !== undefined ? { compactionMaxContextLength } : {}),
      ...(Array.isArray(row.efforts) && row.efforts.length
        ? { reasoningLevels: [...new Set(row.efforts as string[])] }
        : typeof row.reasoningEffort === 'string' && row.reasoningEffort.length
          ? { reasoningLevels: [row.reasoningEffort] }
          : {}),
    };
    recordFreebuffCatalogMetadata(model.id, {
      displayName: model.name,
      legacyDigests: model.legacyDigests,
    });
    models.push(model);
  }
  return { models, refreshAt: value.refreshAt };
}

export interface FreebuffModelCatalogDependencies {
  fetch: typeof fetch;
  withToken: typeof withFreebuffAuthToken;
  now: () => number;
}
const TTL_MS = 5 * 60_000;
const FAILURE_TTL_MS = 30_000;
const cache = new Map<
  string,
  {
    revision: string;
    expiresAt: number;
    value?: FreebuffAccountCatalog;
    inFlight?: Promise<FreebuffAccountCatalog>;
  }
>();

/** One read-only authenticated GET using exactly the CLI-owned credential.
 * No session admission, device registration, model generation or handle mutation.
 * Failures are negative-cached; stale entitlements are never advertised. */
export async function getFreebuffModelCatalog(
  profileDir: string,
  force = false,
  dependencies: FreebuffModelCatalogDependencies = {
    fetch,
    withToken: withFreebuffAuthToken,
    now: Date.now,
  },
): Promise<FreebuffAccountCatalog> {
  const failure = () =>
    new Error(
      'Freebuff account models could not be refreshed. Check the CLI login and refresh models.',
    );
  let revision: string;
  try {
    const metadata = statSync(join(profileDir, 'credentials.json'));
    revision = `${metadata.ino}:${metadata.size}:${metadata.mtimeMs}`;
  } catch {
    cache.delete(profileDir);
    throw failure();
  }
  const previous = cache.get(profileDir);
  const state = previous?.revision === revision ? previous : { revision, expiresAt: 0 };
  if (state.inFlight) return state.inFlight;
  if (!force && dependencies.now() < state.expiresAt) {
    if (state.value) return state.value;
    throw failure();
  }
  const signal = AbortSignal.timeout(65_000); // Includes bounded Keychain consent.
  state.inFlight = dependencies
    .withToken(
      profileDir,
      async (token) => {
        const response = await dependencies.fetch(
          'https://www.codebuff.com/api/v1/freebuff/models',
          {
            method: 'GET',
            headers: { Authorization: `Bearer ${token}`, 'x-freebuff-catalog-protocol': '1' },
            redirect: 'error',
            signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
          },
        );
        if (!response.ok) throw failure();
        return parseFreebuffAccountCatalog(await response.json());
      },
      signal,
    )
    .then((value) => {
      state.value = value;
      state.expiresAt =
        dependencies.now() +
        Math.min(TTL_MS, Math.max(10_000, value.refreshAt - dependencies.now()));
      return value;
    })
    .catch(() => {
      state.value = undefined;
      state.expiresAt = dependencies.now() + FAILURE_TTL_MS;
      throw failure(); // Never expose response bodies, headers, handles or child errors.
    })
    .finally(() => {
      state.inFlight = undefined;
    });
  cache.set(profileDir, state);
  return state.inFlight;
}

export function resetFreebuffModelCatalogCacheForTests(): void {
  cache.clear();
  knownCatalogModels.clear();
}
