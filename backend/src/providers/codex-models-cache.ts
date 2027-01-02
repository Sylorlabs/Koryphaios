// Codex CLI on-disk model metadata cache reader.
//
// The official `codex` CLI maintains an authenticated per-model metadata cache
// at `<profileDir>/models_cache.json` (profileDir is whatever was passed as
// CODEX_HOME / HOME at launch — typically `~/.codex` for the primary account
// and `~/.codex2` for the next one). Each entry contains the model slug plus
// the CLI's OWN view of the context window, the supported reasoning levels,
// the visibility flag, etc. Reading it is the only way to learn the real
// context limit for a model the CLI exposes — the live `model/list` JSON-RPC
// response deliberately omits it.
//
// Mirrors the grok-build pattern (`readGrokCliModelsCache`) so each model's
// CLI-enforced effective context window is stamped onto the discovered
// ModelDef as `contextWindow: <n>` and `contextVerified: true`.

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import type { ModelDef, ProviderContextWindowControl } from '@koryphaios/shared';
import { providerLog } from '../logger';
import { getKoryCodexHome } from './auth-utils';

/** Smallest override Koryphaios forwards to Codex's `model_context_window`. */
export const CODEX_CONTEXT_WINDOW_MIN = 16_000;
/** Step suggested by the Settings control for Codex overrides. */
export const CODEX_CONTEXT_WINDOW_STEP = 16_000;
const CODEX_CONTEXT_WINDOW_FALLBACK_MAX = 1_000_000;

export interface CodexCliModelMeta {
  /** Real model slug as passed to `codex --model`. */
  slug: string;
  /** Display name from the CLI's own cache. */
  displayName?: string;
  /** CLI-enforced effective context window in tokens (compaction boundary,
   *  derived from auto_compact_token_limit / effective_context_window_percent
   *  when the cache reports them). Already validated (>= 1024). */
  contextWindow?: number;
  /** Hard ceiling Codex clamps a user `model_context_window` override to
   *  (`max_context_window`, or `context_window` when that field is absent). */
  maxContextWindow?: number;
  /** Explicit compaction limit from the model entry, when present. */
  autoCompactTokenLimit?: number;
  /** Percent of the raw window Codex treats as usable (e.g. 95). */
  effectiveContextWindowPercent?: number;
  /** CLI-reported max output tokens. */
  maxOutputTokens?: number;
  /** Whether the model should be visible in pickers (visibility === 'list'). */
  visible: boolean;
  /** Parsed reasoning effort levels from the CLI's cache. */
  reasoningLevels?: string[];
  /** CLI-reported default reasoning effort (already in `reasoningLevels`). */
  defaultReasoningLevel?: string;
}

interface CodexModelsCacheFile {
  fetched_at?: string;
  models?: Array<{
    slug?: unknown;
    display_name?: unknown;
    context_window?: unknown;
    max_context_window?: unknown;
    max_output_tokens?: unknown;
    visibility?: unknown;
    supported_reasoning_levels?: Array<{ effort?: unknown }> | null;
    default_reasoning_level?: unknown;
    auto_compact_token_limit?: unknown;
    effective_context_window_percent?: unknown;
  }>;
}

function asPositiveInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  if (value < 1024) return undefined;
  return Math.floor(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function asPercent(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  if (value <= 0 || value > 100) return undefined;
  return value;
}

/**
 * The CLI enforces compaction BEFORE the raw window fills, and Koryphaios
 * paces + displays against that same enforced boundary — not the raw max.
 * Native models carry `effective_context_window_percent` (95); bridge/web
 * models carry an explicit `auto_compact_token_limit` (285000) alongside a
 * percent (85). The explicit limit wins when sane; otherwise the percent of
 * the raw window; otherwise the raw window itself.
 */
function effectiveContextWindow(
  rawWindow: number | undefined,
  compactLimit: number | undefined,
  percent: number | undefined,
): number | undefined {
  if (rawWindow === undefined) return undefined;
  // The explicit compaction trigger is the exact enforced boundary.
  if (compactLimit !== undefined && compactLimit >= 1024) {
    return Math.min(rawWindow, compactLimit);
  }
  if (percent !== undefined) {
    const derived = Math.floor((rawWindow * percent) / 100);
    if (derived >= 1024) return Math.min(rawWindow, derived);
  }
  return rawWindow;
}

/** Parse the raw JSON of `<profileDir>/models_cache.json`. Pure / synchronous. */
export function parseCodexCliModelsCache(raw: string): Map<string, CodexCliModelMeta> {
  const out = new Map<string, CodexCliModelMeta>();
  if (!raw || !raw.trim()) return out;
  let parsed: CodexModelsCacheFile;
  try {
    parsed = JSON.parse(raw) as CodexModelsCacheFile;
  } catch (err: unknown) {
    providerLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'codex: failed to parse models_cache.json',
    );
    return out;
  }
  if (!Array.isArray(parsed.models)) return out;
  for (const entry of parsed.models) {
    const slug = asString(entry?.slug);
    if (!slug) continue;
    // visibility: 'list' = public, 'hide' = internal. Default to public so a
    // cache from a newer CLI that omits the field still lights the picker.
    const visible = entry?.visibility !== 'hide';
    const reasoningLevels = Array.isArray(entry?.supported_reasoning_levels)
      ? entry.supported_reasoning_levels
          .map((e) => asString(e?.effort))
          .filter((level): level is string => !!level)
      : undefined;
    // `context_window` is the canonical default limit; `max_context_window`
    // is the CLI's hard ceiling for a user override and only serves as the
    // default when `context_window` is absent. The stamped value is the
    // CLI-enforced effective boundary (compaction trigger), never larger than
    // the raw window.
    const rawContextWindow =
      asPositiveInt(entry?.context_window) ?? asPositiveInt(entry?.max_context_window);
    const maxContextWindow = asPositiveInt(entry?.max_context_window) ?? rawContextWindow;
    const autoCompactTokenLimit = asPositiveInt(entry?.auto_compact_token_limit);
    const effectiveContextWindowPercent = asPercent(entry?.effective_context_window_percent);
    out.set(slug, {
      slug,
      displayName: asString(entry?.display_name),
      contextWindow: effectiveContextWindow(
        rawContextWindow,
        autoCompactTokenLimit,
        effectiveContextWindowPercent,
      ),
      ...(maxContextWindow !== undefined ? { maxContextWindow } : {}),
      ...(autoCompactTokenLimit !== undefined ? { autoCompactTokenLimit } : {}),
      ...(effectiveContextWindowPercent !== undefined ? { effectiveContextWindowPercent } : {}),
      maxOutputTokens: asPositiveInt(entry?.max_output_tokens),
      visible,
      ...(reasoningLevels && reasoningLevels.length > 0 ? { reasoningLevels } : {}),
      ...(asString(entry?.default_reasoning_level)
        ? { defaultReasoningLevel: asString(entry?.default_reasoning_level) }
        : {}),
    });
  }
  return out;
}

/** Read `<profileDir>/models_cache.json` and return a slug → meta map.
 *  Returns null when the file is missing or unreadable. */
export function readCodexModelsCacheFromProfile(
  profileDir: string,
): Map<string, CodexCliModelMeta> | null {
  if (!profileDir) return null;
  const path = join(profileDir, 'models_cache.json');
  if (!existsSync(path)) return null;
  try {
    return parseCodexCliModelsCache(readFileSync(path, 'utf8'));
  } catch (err: unknown) {
    providerLog.debug(
      { err: err instanceof Error ? err.message : String(err), path },
      'codex: failed to read models_cache.json',
    );
    return null;
  }
}

/** Every place a Codex CLI/app-server profile home can keep `models_cache.json`:
 *  - the caller's account profile directories (e.g. `~/.codex2`);
 *  - Koryphaios's managed app-server home (`<dataDir>/.koryphaios/codex-home`),
 *    where the managed-auth app-server writes its fresh cache;
 *  - the isolated CLI homes (`~/.koryphaios/codex-home*`), which are what a
 *    CLI turn actually runs with (`CODEX_HOME`);
 *  - the user's own Codex homes (`~/.codex`, `~/.codex2`, …). */
export function codexModelCacheCandidates(profileDirs: readonly string[] = []): string[] {
  const dirs: string[] = [];
  const add = (dir: string | undefined): void => {
    const trimmed = dir?.trim();
    if (trimmed && !dirs.includes(trimmed)) dirs.push(trimmed);
  };
  for (const dir of profileDirs) add(dir);
  // The managed app-server owns its own CODEX_HOME and refreshes this cache.
  add(getKoryCodexHome());
  const home = homedir();
  if (home) {
    const koryRoot = join(home, '.koryphaios');
    add(join(koryRoot, 'codex-home'));
    try {
      for (const entry of readdirSync(koryRoot, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.startsWith('codex-home-')) {
          add(join(koryRoot, entry.name));
        }
      }
    } catch {
      // The isolated homes root is created lazily; absent is normal.
    }
    add(join(home, '.codex'));
    // Follow the same pattern Codex uses internally for the next profile.
    for (let i = 2; i <= 9; i++) add(join(home, `.codex${i}`));
  }
  return dirs;
}

/** Read every known Codex profile home and merge them into one map. Caches
 *  are ranked by file modification time, newest first, so a fresh managed
 *  app-server cache beats an older isolated-home copy (and a newly refreshed
 *  per-account cache beats the primary profile for shared slugs). */
export function readAllCodexModelsCaches(
  profileDirs: readonly string[] = [],
): Map<string, CodexCliModelMeta> {
  const merged = new Map<string, CodexCliModelMeta>();
  const caches: Array<{ mtimeMs: number; entries: Map<string, CodexCliModelMeta> }> = [];
  for (const profileDir of codexModelCacheCandidates(profileDirs)) {
    const path = join(profileDir, 'models_cache.json');
    if (!existsSync(path)) continue;
    try {
      const entries = parseCodexCliModelsCache(readFileSync(path, 'utf8'));
      if (entries.size === 0) continue;
      const mtimeMs = statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0;
      caches.push({ mtimeMs, entries });
    } catch (err: unknown) {
      providerLog.debug(
        { err: err instanceof Error ? err.message : String(err), path },
        'codex: failed to read models_cache.json',
      );
    }
  }
  caches.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const { entries } of caches) {
    for (const [slug, meta] of entries) {
      if (!merged.has(slug)) merged.set(slug, meta);
    }
  }
  return merged;
}

/** Apply the CLI's authoritative `models_cache.json` metadata onto a list of
 *  already-discovered ModelDefs. Per-model values only overwrite when the
 *  cache actually reports a real value — invented zeros are not preserved.
 *  Returns a new array; the input is not mutated. */
function validCodexContextWindowOverride(value: number | undefined): value is number {
  return (
    typeof value === 'number' && Number.isSafeInteger(value) && value >= CODEX_CONTEXT_WINDOW_MIN
  );
}

/** Effective context window for a model after applying the provider-level
 *  Codex override. Codex clamps `model_context_window` to the model's own
 *  `max_context_window`, then applies its effective-window rules. */
export function resolveCodexContextWindowOverride(
  configured: number | undefined,
  meta: CodexCliModelMeta | undefined,
): number | undefined {
  if (!validCodexContextWindowOverride(configured)) return undefined;
  const modelMax = meta?.maxContextWindow ?? meta?.contextWindow;
  const rawWindow =
    modelMax !== undefined && modelMax > 0 ? Math.min(configured, modelMax) : configured;
  const effective = effectiveContextWindow(
    rawWindow,
    meta?.autoCompactTokenLimit,
    meta?.effectiveContextWindowPercent,
  );
  return effective !== undefined && effective >= 1024 ? effective : undefined;
}

/** Apply the saved provider-level context-window override to Codex models.
 *  The default value stays untouched when no valid override is configured;
 *  each model is clamped to its own hard ceiling. */
export function applyCodexContextWindowOverride(
  models: ModelDef[],
  configured: number | undefined,
  cache: Map<string, CodexCliModelMeta> | null,
): ModelDef[] {
  if (!validCodexContextWindowOverride(configured)) return models;
  return models.map((model) => {
    const key = model.apiModelId ?? model.id;
    const effective = resolveCodexContextWindowOverride(
      configured,
      key ? cache?.get(key) : undefined,
    );
    if (!effective) return model;
    return { ...model, contextWindow: effective, contextVerified: true };
  });
}

/** Settings editor contract for Codex's free-form `model_context_window`. */
export function codexContextWindowControl(
  cache: Map<string, CodexCliModelMeta> | null,
  models: readonly ModelDef[],
): ProviderContextWindowControl | undefined {
  if (models.length === 0) return undefined;
  let max = 0;
  for (const meta of cache?.values() ?? []) {
    if (!meta.visible) continue;
    const candidate = meta.maxContextWindow ?? meta.contextWindow;
    if (candidate !== undefined && candidate > max) max = candidate;
  }
  // The CLI cache owns the real model ceiling. Only fall back to catalog
  // metadata when no cache entry reports one; a third-party catalog can list
  // the raw API window above what Codex actually allows.
  if (max === 0) {
    for (const model of models) {
      if (typeof model.contextWindow === 'number' && model.contextWindow > max) {
        max = model.contextWindow;
      }
    }
  }
  if (!Number.isFinite(max) || max < CODEX_CONTEXT_WINDOW_MIN) {
    max = CODEX_CONTEXT_WINDOW_FALLBACK_MAX;
  }
  return {
    min: CODEX_CONTEXT_WINDOW_MIN,
    max,
    step: CODEX_CONTEXT_WINDOW_STEP,
    description:
      'Forwarded to Codex as model_context_window. Codex clamps each model to its own maximum.',
  };
}

export function enrichCodexModelsWithCliCache(
  models: ModelDef[],
  cache: Map<string, CodexCliModelMeta> | null,
): ModelDef[] {
  if (!cache || cache.size === 0) return models;
  return models.map((m) => {
    const key = m.apiModelId ?? m.id;
    if (!key) return m;
    const meta = cache.get(key);
    if (!meta) return m;
    const next: ModelDef = { ...m };
    if (meta.contextWindow && meta.contextWindow > 0) {
      next.contextWindow = meta.contextWindow;
      next.contextVerified = true;
    }
    if (meta.maxOutputTokens && meta.maxOutputTokens > 0) {
      next.maxOutputTokens = meta.maxOutputTokens;
    }
    if (meta.displayName && !m.name) next.name = meta.displayName;
    if (
      (!m.reasoningLevels || m.reasoningLevels.length === 0) &&
      meta.reasoningLevels &&
      meta.reasoningLevels.length > 0
    ) {
      next.reasoningLevels = meta.reasoningLevels;
      next.canReason = true;
    }
    return next;
  });
}
