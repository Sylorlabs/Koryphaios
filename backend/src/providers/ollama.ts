/**
 * Ollama (local) and Ollama Cloud — one OpenAI-compatible chat surface, two
 * discovery contracts.
 *
 * Wire facts verified live on 2026-12-23:
 *
 *   - Local: verification probes the native `GET /api/tags`, but discovery
 *     used to read the OpenAI shim at `GET /v1/models`. The native list is
 *     the authoritative one (installed models plus, for a signed-in server,
 *     cloud models), and each row carries a `capabilities` list
 *     (`completion`, `thinking`, `vision`, `tools`, `embedding`, …).
 *     Discovery therefore reads `/api/tags` and only falls back to the
 *     `/v1/models` shim when the native endpoint is unreachable or returns
 *     a shape it does not recognise. Chat still goes through `/v1`.
 *   - Cloud: `GET /v1/models` returns the bare OpenAI `data` ids AND a
 *     sibling rich `models` array keyed by `slug`, carrying `visibility`,
 *     `supported_in_api`, `context_window`, `supported_reasoning_levels`
 *     (`{ effort, description }` objects) and `input_modalities`. The SDK
 *     discards the sibling array, so discovery fetches the payload raw and
 *     merges each rich row onto its bare id. Rows Ollama marks
 *     `visibility: "hide"` or `supported_in_api: false` (the decision-only
 *     Clef models) are not API-selectable and never enter the picker.
 *   - The manifest once listed the cloud base as `https://ollama.com/api`,
 *     whose `/models` path 404s. The canonical base is
 *     `https://api.ollama.com/v1`; a persisted `/api` base is rewritten to
 *     `/v1` here so an old config cannot point chat and discovery at a
 *     dead path.
 */

import type { ProviderConfig, ProviderName } from '@koryphaios/shared';
import { providerLog } from '../logger';
import { OpenAIProvider } from './openai';

/** Canonical Ollama Cloud OpenAI-compatible base. */
export const OLLAMA_CLOUD_DEFAULT_BASE_URL = 'https://api.ollama.com/v1';

const DISCOVERY_TIMEOUT_MS = 30_000;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asTrimmedString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * Rewrite the retired `…/api` cloud base (whose `/models` 404s) onto the
 * canonical `/v1` surface. Any other configured base passes through.
 */
export function normalizeOllamaCloudBaseUrl(baseUrl?: string): string {
  const trimmed = baseUrl?.trim().replace(/\/+$/, '');
  if (!trimmed) return OLLAMA_CLOUD_DEFAULT_BASE_URL;
  if (trimmed.endsWith('/api')) return `${trimmed.slice(0, -'/api'.length)}/v1`;
  return trimmed;
}

/**
 * Merge Ollama Cloud's rich `models` rows onto the bare OpenAI `data` ids.
 * Data order wins; rich-only slugs are appended (the chat-candidate filter
 * still drops hidden/unsupported rows). Returns `[]` for unrecognised
 * payloads so the caller surfaces a discovery failure instead of inventing
 * an empty catalog.
 */
export function normalizeOllamaCloudCatalog(payload: unknown): Array<Record<string, unknown>> {
  const body = asRecord(payload);
  if (!body) return [];
  const dataRows = Array.isArray(body.data) ? body.data : [];
  const richBySlug = new Map<string, Record<string, unknown>>();
  if (Array.isArray(body.models)) {
    for (const entry of body.models) {
      const row = asRecord(entry);
      const slug = asTrimmedString(row?.slug) ?? asTrimmedString(row?.id) ?? asTrimmedString(row?.name);
      if (row && slug && !richBySlug.has(slug)) richBySlug.set(slug, row);
    }
  }
  const rows: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  for (const entry of dataRows) {
    const row = asRecord(entry);
    const id = asTrimmedString(row?.id) ?? asTrimmedString(row?.name) ?? asTrimmedString(row?.model);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    rows.push({ ...(richBySlug.get(id) ?? {}), ...(row ?? {}), id });
  }
  for (const [slug, rich] of richBySlug) {
    if (seen.has(slug)) continue;
    seen.add(slug);
    rows.push({ ...rich, id: asTrimmedString(rich.id) ?? slug });
  }
  return rows;
}

/**
 * Normalise a native `/api/tags` payload into catalog rows carrying an
 * `id`. Returns `null` when the payload is neither the tags shape nor an
 * OpenAI `data` list, so the caller can fall back to the `/v1/models`
 * shim instead of reporting a confidently empty catalog for a shape it
 * merely failed to recognise.
 */
export function normalizeOllamaTagsCatalog(payload: unknown): Array<Record<string, unknown>> | null {
  const body = asRecord(payload);
  if (!body) return null;
  const source = Array.isArray(body.models) ? body.models : Array.isArray(body.data) ? body.data : null;
  if (!source) return null;
  const rows: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  for (const entry of source) {
    const row = asRecord(entry);
    const id = asTrimmedString(row?.name) ?? asTrimmedString(row?.model) ?? asTrimmedString(row?.id);
    if (!row || !id || seen.has(id)) continue;
    seen.add(id);
    rows.push({ ...row, id });
  }
  return rows;
}

/**
 * Rows Ollama itself declares unusable for chat:
 *   - cloud rich rows hidden from the API (`visibility: "hide"`) or not
 *     supported in the API (`supported_in_api: false`), and
 *   - native tag rows whose stated capabilities omit `completion`
 *     (decision-only, embedding and similar rows).
 * Silence (no such fields) is not a claim, so the generic keyword filter
 * upstream stays the only other gate.
 */
export function isOllamaChatRow(raw: unknown): boolean {
  const row = asRecord(raw);
  if (!row) return true;
  if (row.visibility === 'hide') return false;
  if (row.supported_in_api === false) return false;
  if (Array.isArray(row.capabilities)) {
    const capabilities = row.capabilities
      .filter((c): c is string => typeof c === 'string')
      .map((c) => c.trim().toLowerCase());
    if (capabilities.length > 0 && !capabilities.includes('completion')) return false;
  }
  return true;
}

export class OllamaProvider extends OpenAIProvider {
  constructor(config: ProviderConfig, name: ProviderName = 'ollama', baseUrl?: string) {
    super(
      config,
      name,
      baseUrl ??
        (name === 'ollamacloud' ? normalizeOllamaCloudBaseUrl(config.baseUrl) : config.baseUrl),
    );
  }

  override isAvailable(): boolean {
    // Local Ollama is endpoint-authenticated, never key-authenticated.
    if (this.name === 'ollama') {
      return !this.config.disabled && !!(this.config.baseUrl?.trim() || this.baseUrl?.trim());
    }
    return super.isAvailable();
  }

  protected override isChatModelCandidate(raw: unknown, id: string): boolean {
    return super.isChatModelCandidate(raw, id) && isOllamaChatRow(raw);
  }

  /** Host root of a local server, for the native `/api/tags` endpoint. */
  private localRoot(): string {
    return (this.baseUrl ?? this.config.baseUrl ?? '')
      .replace(/\/v1\/?$/, '')
      .replace(/\/+$/, '');
  }

  private discoveryHeaders(): Headers {
    const headers = new Headers();
    for (const [key, value] of Object.entries(this.config.headers ?? {})) {
      if (typeof value === 'string' && value) headers.set(key, value);
    }
    const credential = this.config.apiKey?.trim() || this.config.authToken?.trim();
    if (credential) headers.set('Authorization', `Bearer ${credential}`);
    return headers;
  }

  private async fetchDiscoveryJson(url: string): Promise<unknown> {
    const response = await this.requestFetch()(url, {
      method: 'GET',
      headers: this.discoveryHeaders(),
      signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
    });
    if (!response.ok) {
      const error = new Error(
        `Ollama model discovery returned HTTP ${response.status} (${url}).`,
      ) as Error & { status?: number };
      error.status = response.status;
      throw error;
    }
    return (await response.json()) as unknown;
  }

  protected override async listRemoteModels(): Promise<
    AsyncIterable<unknown> | Iterable<unknown>
  > {
    if (this.name === 'ollamacloud') {
      const base = normalizeOllamaCloudBaseUrl(this.baseUrl ?? this.config.baseUrl);
      const payload = await this.fetchDiscoveryJson(`${base}/models`);
      const rows = normalizeOllamaCloudCatalog(payload);
      if (rows.length === 0) {
        throw new Error('Ollama Cloud model catalog returned no model entries.');
      }
      return rows;
    }

    // Local: the native tags list is authoritative (installed plus, when
    // signed in, cloud models). Fall back to the OpenAI shim only when the
    // native endpoint cannot be read or is not recognised.
    try {
      const payload = await this.fetchDiscoveryJson(`${this.localRoot()}/api/tags`);
      const rows = normalizeOllamaTagsCatalog(payload);
      if (rows !== null) return rows;
      providerLog.debug(
        { provider: this.name },
        'Native /api/tags payload unrecognised; falling back to /v1/models',
      );
    } catch (error) {
      providerLog.debug(
        { provider: this.name, error: error instanceof Error ? error.message : String(error) },
        'Native /api/tags discovery failed; falling back to /v1/models',
      );
    }
    return super.listRemoteModels();
  }
}
