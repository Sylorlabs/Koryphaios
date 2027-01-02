// Capy catalog mapper and shared constants.
//
// Capy's public API (https://api.capy.ai/api/v1) accepts a user-minted
// `capy_…` API key (Capy → Settings → API). Verified against Capy's OpenAPI
// contract (https://docs.capy.ai/openapi.json, checked 2026-12-24): there is
// NO raw inference endpoint (no `/chat/completions`) and no client-tool
// surface — models run only inside Capy cloud-agent threads, which execute
// Capy's own tools. `capy.ts` therefore runs text-only thread turns and
// refuses tool-bearing turns honestly. The catalog endpoint itself is real:
// `GET /api/v1/models` returns `{ items, default }` rows shaped
// `{ id, name, billing, route, reasoningModes, flex, fast, pro, ultrafast }`
// with NO pricing, context-window, or output-limit fields. Prices below
// therefore come only from Capy's published pricing page and are never
// guessed for live-catalog rows.

import type { ModelDef } from '@koryphaios/shared';

export const CAPY_API_BASE_URL = 'https://api.capy.ai/api/v1';
export const CAPY_API_DOCS_URL = 'https://docs.capy.ai/api-reference/authentication';

/** Concise user copy for provider connect / error surfaces. */
export const CAPY_API_KEY_HINT =
  'Mint a `capy_…` API key in Capy → Settings → API (a service user with a spend cap is recommended). Docs: https://docs.capy.ai/api-reference/authentication. Note Capy itself refuses `-ads` free models on the API path; those models are only available inside Capy\'s web/desktop UI.';

/** True for Capy's free ad-supported models, which the API path refuses. */
export function isCapyAdsOnlyModel(id: string): boolean {
  const slug = id.trim().toLowerCase().replace(/^capy\//, '');
  return slug.endsWith('-ads');
}

/**
 * One raw Capy catalog row. The live `GET /models` wire shape (per Capy's
 * OpenAPI) is `{ id, name, billing, route, reasoningModes, ... }` inside a
 * `{ items, default }` envelope. The legacy OpenAI-style fields (`limits`,
 * `pricing`, `efforts`, `label`) are accepted too so the verified baseline
 * below and any alternate gateway shape keep working, but they are NOT what
 * Capy's real API sends — in particular its rows carry no pricing at all.
 */
export interface CapyCatalogRow {
  id: string;
  label?: string;
  name?: string;
  limits?: { context?: number; output?: number };
  efforts?: string[];
  reasoningModes?: string[];
  defaultEffort?: string | null;
  pricing?: { input?: number; output?: number };
}

const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_MAX_OUTPUT = 32_768;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asTrimmedString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function asPositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function asNonNegativeNumber(value: unknown): number | undefined {
  const parsed = typeof value === 'string' ? Number.parseFloat(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/**
 * Unwrap a Capy catalog payload. The real wire envelope is `{ items }`
 * (Capy's OpenAPI `ModelListEncoded`); `{ data }` / `{ models }` cover
 * OpenAI-style gateways and tests, and a bare array is accepted too.
 */
function catalogRows(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  const body = asRecord(raw);
  if (Array.isArray(body?.items)) return body.items;
  if (Array.isArray(body?.data)) return body.data;
  if (Array.isArray(body?.models)) return body.models;
  return [];
}

/**
 * Map Capy catalog rows into Koryphaios `ModelDef` records.
 *
 * `-ads` models are excluded: Capy refuses them on the API/CLI/Slack/
 * automations paths, so offering them would let a user pick a model that
 * cannot answer a turn. `reasoningLevels` carries only the vendor's real
 * non-`'none'` efforts — never a fabricated ladder.
 *
 * Pricing honesty (the bug this fixes): Capy's real `/models` rows publish
 * NO per-token prices, so a live row must omit cost fields entirely. A
 * missing price must never become `0` — downstream, `0` reads as "free"
 * (SmartRouterService treats unknown cost as free, and the model picker
 * renders `$0 / $0 per 1M`), which is how the paid Muse Ember 1.1 was
 * shown as free. Cost fields are emitted only when the catalog actually
 * reported a number (the verified baseline, or a gateway that sends them).
 */
export function modelsFromCapyCatalog(raw: unknown): ModelDef[] {
  const seen = new Set<string>();
  const out: ModelDef[] = [];

  for (const entry of catalogRows(raw)) {
    const row = asRecord(entry);
    if (!row) continue;
    const id = asTrimmedString(row.id);
    if (!id || seen.has(id)) continue;
    if (isCapyAdsOnlyModel(id)) continue;
    seen.add(id);

    const limits = asRecord(row.limits);
    const pricing = asRecord(row.pricing);
    // Legacy `efforts` (baseline/tests) or the real wire field `reasoningModes`.
    const rawEfforts = Array.isArray(row.efforts)
      ? row.efforts
      : Array.isArray(row.reasoningModes)
        ? row.reasoningModes
        : [];
    const efforts = rawEfforts
      .filter(
        (effort): effort is string => typeof effort === 'string' && effort.trim().length > 0,
      )
      .map((effort) => effort.trim());
    const reasoningLevels = efforts.filter((effort) => effort.toLowerCase() !== 'none');

    const contextWindow =
      asPositiveInt(limits?.context) ?? asPositiveInt(row.context_length) ?? DEFAULT_CONTEXT_WINDOW;
    const maxOutputTokens =
      asPositiveInt(limits?.output) ?? asPositiveInt(row.max_output_tokens) ?? DEFAULT_MAX_OUTPUT;
    const costPerMInputTokens =
      asNonNegativeNumber(pricing?.input) ?? asNonNegativeNumber(row.input_cost_per_token);
    const costPerMOutputTokens =
      asNonNegativeNumber(pricing?.output) ?? asNonNegativeNumber(row.output_cost_per_token);

    out.push({
      id,
      name: asTrimmedString(row.label) ?? asTrimmedString(row.name) ?? id,
      provider: 'capy',
      contextWindow,
      maxOutputTokens,
      canReason: efforts.length > 0,
      reasoningLevels,
      supportsAttachments: true,
      supportsStreaming: true,
      ...(costPerMInputTokens !== undefined ? { costPerMInputTokens } : {}),
      ...(costPerMOutputTokens !== undefined ? { costPerMOutputTokens } : {}),
    });
  }

  return out;
}

/**
 * Verified non-ads baseline catalog, in raw Capy catalog shape, so cold
 * start is never empty before the live `GET /models` refresh lands.
 *
 * Prices and context verified against Capy's published pricing
 * (https://docs.capy.ai/models-and-pricing, checked 2026-12-24):
 * `particle/particle-1` is the $0.00/$0.00 no-charge model, and
 * `meta/muse-ember-1.1` is PAID at $0.07 input / $0.35 output per 1M in a
 * 1.05M context — it is not free. The published "(free with ads)" models
 * (`*-ads`) are web/desktop-only and deliberately excluded here. Output
 * limits are not published by Capy, so the mapper's generic default applies;
 * once the live refresh lands, rows without published pricing correctly
 * carry no cost fields at all (shown as "price unknown", never $0/free).
 */
export const CAPY_BASELINE_API_MODELS: readonly CapyCatalogRow[] = [
  {
    id: 'particle/particle-1',
    label: 'Particle 1',
    limits: { context: 1_050_000, output: 32_768 },
    efforts: [],
    defaultEffort: null,
    pricing: { input: 0, output: 0 },
  },
  {
    id: 'meta/muse-ember-1.1',
    label: 'Muse Ember 1.1',
    limits: { context: 1_050_000, output: 32_768 },
    efforts: [],
    defaultEffort: null,
    pricing: { input: 0.07, output: 0.35 },
  },
] as const;
