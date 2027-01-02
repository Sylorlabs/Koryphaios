// Provider/account-scoped discovery evidence. Separate from chat picker,
// which retains legacy compatibility for id-only catalogs. Never dispatch
// requests to a URL supplied by a catalog row.
import { createHash } from 'node:crypto';
import type { ProviderConfig } from '@koryphaios/shared';

import type {
  CatalogEvidence,
  KnownModelEndpoint,
  CatalogParameter,
  ModelCapabilityRecord,
  ModelCapabilityCatalog,
} from '@koryphaios/shared';
export type {
  CatalogEvidence,
  KnownModelEndpoint,
  CatalogParameter,
  ModelCapabilityRecord,
  ModelCapabilityCatalog,
} from '@koryphaios/shared';

export const emptyCapabilityCatalog = (
  state: ModelCapabilityCatalog['state'],
): ModelCapabilityCatalog => ({ state, models: [] });

const unknown = <T>(): CatalogEvidence<T> => ({ state: 'unknown' });
const conflict = <T>(): CatalogEvidence<T> => ({ state: 'conflict' });

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function strings(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > 256) return undefined;
  if (value.some((v) => typeof v !== 'string' || !v.trim() || v.length > 160)) return undefined;
  return [...new Set(value.map((v: string) => v.trim().toLowerCase()))].sort();
}

function readLists(...candidates: unknown[]): CatalogEvidence<string> {
  let known: string[] | undefined;
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null) continue;
    const value = strings(candidate);
    if (!value) return conflict();
    if (known && JSON.stringify(known) !== JSON.stringify(value)) return conflict();
    known = value;
  }
  return known === undefined ? unknown() : { state: 'stated', values: known };
}

const ENDPOINTS: Record<string, KnownModelEndpoint> = {
  chat: 'chat-completions',
  'chat/completions': 'chat-completions',
  responses: 'responses',
  completions: 'completions',
  messages: 'messages',
  images: 'images',
  'images/generations': 'images',
  'images/edits': 'image-edits',
  videos: 'videos',
  embeddings: 'embeddings',
  rerank: 'rerank',
  'audio/speech': 'speech',
  'audio/transcriptions': 'transcriptions',
  generatecontent: 'generate-content',
  predict: 'predict',
  systemone: 'system-one',
  embedcontent: 'embeddings',
  batchembedcontents: 'embeddings',
};

function endpointName(value: string): KnownModelEndpoint | undefined {
  // Only exact known route names and versioned relative paths. Full URLs,
  // query strings, fragments, and arbitrary paths cannot become authority.
  const path = value.replace(/^\/(?:api\/)?v1(?:beta)?\//, '').replace(/^\//, '');
  return Object.hasOwn(ENDPOINTS, path) ? ENDPOINTS[path] : undefined;
}

function endpointEvidence(...candidates: unknown[]): CatalogEvidence<KnownModelEndpoint> {
  const normalized = candidates.map((candidate) => {
    const raw = record(candidate).value ?? candidate;
    if (raw === undefined || raw === null) return raw;
    const values = strings(typeof raw === 'string' ? [raw] : raw);
    // Some providers publish endpoint objects (deployment records) rather
    // than a list of request paths. No request-route evidence is available in
    // that shape, rather than an explicit claim of zero supported routes.
    if (!values) return undefined;
    // Preserve unknown values when looking for contradictory statements;
    // discard them only from the final known-route projection.
    return [...new Set(values.map((v) => endpointName(v) ?? v))].sort();
  });
  const evidence = readLists(...normalized);
  if (evidence.state !== 'stated') return evidence;
  const values = evidence.values.filter((v): v is KnownModelEndpoint =>
    Object.values(ENDPOINTS).includes(v as KnownModelEndpoint),
  );
  if (evidence.values.length > 0 && values.length === 0) return unknown();
  return {
    state: 'stated',
    values,
    ...(values.length !== evidence.values.length ? { partial: true as const } : {}),
  };
}

export function readModelCapability(raw: unknown, id: string): ModelCapabilityRecord {
  const row = record(raw);
  const architecture = record(row.architecture);
  const modalities = record(row.modalities);
  const caps = record(row.capabilities);
  const parameterNames = readLists(row.supported_parameters, caps.supported_parameters);
  const defaults = record(row.default_parameters);
  const parameters: CatalogEvidence<CatalogParameter> =
    parameterNames.state === 'stated'
      ? {
          state: 'stated',
          values: parameterNames.values
            .filter((name) => /^[a-z][a-z0-9_]{0,63}$/.test(name))
            .map((name) => {
              const value = Object.hasOwn(defaults, name) ? defaults[name] : undefined;
              const scalar =
                value === null ||
                typeof value === 'boolean' ||
                (typeof value === 'number' && Number.isFinite(value)) ||
                (typeof value === 'string' && value.length <= 160);
              return {
                name,
                ...(scalar ? { defaultValue: value as CatalogParameter['defaultValue'] } : {}),
              };
            }),
        }
      : parameterNames;
  const labelValue = row.display_name ?? row.name;
  const label =
    typeof labelValue === 'string' && labelValue.trim() && labelValue.length <= 512
      ? labelValue.trim()
      : id;
  return {
    id,
    label,
    source: 'provider-catalog',
    input: readLists(row.input_modalities, architecture.input_modalities, modalities.input),
    output: readLists(row.output_modalities, architecture.output_modalities, modalities.output),
    endpoints: endpointEvidence(
      row.endpoints,
      row.supported_endpoints,
      row.endpoint,
      row.supportedGenerationMethods,
    ),
    parameters,
    availability:
      row.supported_in_api === false ||
      (typeof row.visibility === 'string' && row.visibility.trim().toLowerCase() === 'hide')
        ? 'excluded'
        : 'reported',
  };
}

export function declaredModelCapability(id: string): ModelCapabilityRecord {
  return {
    id,
    label: id,
    source: 'user-declared',
    availability: 'declared',
    input: unknown(),
    output: unknown(),
    endpoints: unknown(),
    parameters: unknown(),
  };
}

/** Duplicate rows for an exact id cannot silently overwrite contradictory facts. */
export function mergeCapabilityRows(
  a: ModelCapabilityRecord,
  b: ModelCapabilityRecord,
): ModelCapabilityRecord {
  function merge<T>(x: CatalogEvidence<T>, y: CatalogEvidence<T>): CatalogEvidence<T> {
    if (x.state === 'conflict' || y.state === 'conflict') return conflict();
    if (x.state === 'unknown') return y;
    if (y.state === 'unknown') return x;
    if (JSON.stringify(x.values) !== JSON.stringify(y.values)) return conflict();
    return x.partial && !y.partial ? y : x;
  }
  return {
    ...a,
    input: merge(a.input, b.input),
    output: merge(a.output, b.output),
    endpoints: merge(a.endpoints, b.endpoints),
    parameters: merge(a.parameters, b.parameters),
    availability:
      a.availability === 'excluded' || b.availability === 'excluded' ? 'excluded' : 'reported',
  };
}

export function catalogDisallowsChat(
  model: ModelCapabilityRecord,
  endpoint: KnownModelEndpoint = 'chat-completions',
): boolean {
  return (
    model.availability === 'excluded' ||
    model.output.state === 'conflict' ||
    model.endpoints.state === 'conflict' ||
    (model.output.state === 'stated' && !model.output.values.includes('text')) ||
    (model.endpoints.state === 'stated' &&
      !model.endpoints.partial &&
      !model.endpoints.values.includes(endpoint))
  );
}

export function hasCatalogOutput(model: ModelCapabilityRecord, modality: string): boolean {
  return (
    model.availability === 'reported' &&
    model.source === 'provider-catalog' &&
    model.output.state === 'stated' &&
    model.output.values.includes(modality)
  );
}

export function hasCatalogEndpoint(
  model: ModelCapabilityRecord,
  endpoint: KnownModelEndpoint,
): boolean {
  return (
    model.availability === 'reported' &&
    model.source === 'provider-catalog' &&
    model.endpoints.state === 'stated' &&
    model.endpoints.values.includes(endpoint)
  );
}

/** Process-local comparison only: never persist, log, or return this digest.
 * Includes credential changes, since two keys for one account label can have
 * different catalog access. No endpoint or credential is returned to callers. */
export function capabilityScope(config: ProviderConfig): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        config.name,
        config.activeAccountId ?? '',
        config.baseUrl ?? '',
        config.kind ?? '',
        config.adapter ?? '',
        config.deployment ?? '',
        config.disabled ?? false,
        config.apiKey ?? '',
        config.authToken ?? '',
        Object.entries(config.headers ?? {}).sort(([a], [b]) => a.localeCompare(b)),
      ]),
    )
    .digest('hex');
}
