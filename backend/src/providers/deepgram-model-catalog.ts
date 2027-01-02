import type {
  AdapterCatalogRoute,
  ModelCapabilityCatalog,
  ModelCapabilityRecord,
  ProviderConfig,
} from '@koryphaios/shared';
import {
  capabilityScope,
  emptyCapabilityCatalog,
  mergeCapabilityRows,
} from './model-capability-catalog';
import { isModelListCacheFresh } from './model-list-cache';

const PUBLIC_CATALOG = 'https://api.deepgram.com/v1/models';
const MAX_BYTES = 2 * 1024 * 1024;
const STT_ROUTE: AdapterCatalogRoute = {
  endpoint: 'deepgram-listen',
  surface: 'transcription',
  input: ['audio'],
  output: ['text'],
  forwardedParameters: ['model', 'language', 'smart_format'],
};
const TTS_ROUTE: AdapterCatalogRoute = {
  endpoint: 'deepgram-speak',
  surface: 'speech',
  input: ['text'],
  output: ['audio'],
  forwardedParameters: ['model', 'text'],
};

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Official public /v1/models distinguishes STT and TTS at the envelope, and
 * states batch vs streaming on STT rows. A model name or public listing is
 * neither a modality classifier nor proof of this API key's entitlement. */
export function parseDeepgramCatalog(payload: unknown): ModelCapabilityRecord[] {
  const data = object(payload);
  const groups = [data.stt, data.tts];
  if (
    groups.every((group) => !Array.isArray(group)) ||
    groups.some((group) => group !== undefined && !Array.isArray(group))
  )
    throw new Error('Unrecognized Deepgram model catalog');
  const rows = new Map<string, ModelCapabilityRecord>();
  for (const [index, group] of groups.entries()) {
    if (!Array.isArray(group)) continue;
    for (const entry of group.slice(0, 10_000)) {
      const value = object(entry);
      const id = value.canonical_name;
      if (typeof id !== 'string' || !id.trim() || id.length > 512 || !/^[a-zA-Z0-9_.:-]+$/.test(id))
        continue;
      const stt = index === 0;
      const endpoints: ModelCapabilityRecord['endpoints'] = stt
        ? value.batch === undefined && value.streaming === undefined
          ? { state: 'unknown' }
          : {
              state: 'stated',
              values: [
                ...(value.batch === true ? ['deepgram-listen' as const] : []),
                ...(value.streaming === true ? ['deepgram-stream' as const] : []),
              ],
              ...(typeof value.batch !== 'boolean' || typeof value.streaming !== 'boolean'
                ? { partial: true as const }
                : {}),
            }
        : { state: 'stated', values: ['deepgram-speak'] };
      const languages = Array.isArray(value.languages)
        ? [
            ...new Set(
              value.languages.filter(
                (language): language is string =>
                  typeof language === 'string' && /^[a-zA-Z0-9-]{1,32}$/.test(language),
              ),
            ),
          ].slice(0, 128)
        : undefined;
      const route = stt
        ? value.batch === true
          ? {
              ...STT_ROUTE,
              forwardedParameters:
                value.formatted_output === false
                  ? STT_ROUTE.forwardedParameters.filter(
                      (parameter) => parameter !== 'smart_format',
                    )
                  : STT_ROUTE.forwardedParameters,
            }
          : undefined
        : TTS_ROUTE;
      const next: ModelCapabilityRecord = {
        id,
        label: id,
        source: 'provider-catalog',
        availability: 'reported',
        input: { state: 'stated', values: stt ? ['audio'] : ['text'] },
        output: { state: 'stated', values: stt ? ['text'] : ['audio'] },
        endpoints,
        parameters: { state: 'unknown' },
        ...(languages ? { languages } : {}),
        ...(route ? { adapterRoute: route } : {}),
      };
      const prior = rows.get(id);
      if (!prior) rows.set(id, next);
      else {
        // Duplicate versions with conflicting modes are not proof of this
        // canonical id's actual route. Fail closed rather than union grants.
        const merged = mergeCapabilityRows(prior, next);
        if (merged.output.state === 'conflict' || merged.endpoints.state === 'conflict')
          delete merged.adapterRoute;
        rows.set(id, merged);
      }
    }
  }
  return [...rows.values()];
}

let cache: { scope: string; at: number; catalog: ModelCapabilityCatalog } | undefined;
let inFlight: { scope: string; promise: Promise<ModelCapabilityCatalog> } | undefined;
let generation = 0;

async function readPublicCatalog(): Promise<ModelCapabilityRecord[]> {
  // The public endpoint needs no API key. Never forward the user's credential,
  // follow redirects, or fetch the sample/image URLs contained in returned rows.
  const response = await fetch(PUBLIC_CATALOG, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok || !response.body) throw new Error('Deepgram catalog unavailable');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > MAX_BYTES) throw new Error('Deepgram catalog exceeds limit');
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return parseDeepgramCatalog(JSON.parse(text));
}

export function isOfficialDeepgramScope(config: ProviderConfig): boolean {
  return (config.baseUrl ?? '').replace(/\/+$/, '') === 'https://api.deepgram.com/v1';
}

/** No cross-scope reuse. A configured proxy/custom base is not the official
 * public Deepgram endpoint and cannot inherit its advertised models. */
export async function getDeepgramCatalog(config: ProviderConfig): Promise<ModelCapabilityCatalog> {
  if (!isOfficialDeepgramScope(config) || config.disabled)
    return emptyCapabilityCatalog('not-integrated');
  const scope = capabilityScope(config);
  if (cache?.scope === scope && isModelListCacheFresh(cache.at))
    return structuredClone(cache.catalog);
  if (inFlight?.scope === scope) return structuredClone(await inFlight.promise);
  const current = ++generation;
  const promise = (async (): Promise<ModelCapabilityCatalog> => {
    try {
      const models = await readPublicCatalog();
      if (current !== generation || capabilityScope(config) !== scope)
        return emptyCapabilityCatalog('stale');
      const catalog: ModelCapabilityCatalog = {
        state: 'fresh',
        observedAt: Date.now(),
        models,
      };
      cache = { scope, at: Date.now(), catalog };
      return catalog;
    } catch {
      if (current !== generation || capabilityScope(config) !== scope)
        return emptyCapabilityCatalog('stale');
      const catalog = emptyCapabilityCatalog(cache?.scope === scope ? 'stale' : 'unavailable');
      cache = { scope, at: Date.now(), catalog };
      return catalog;
    } finally {
      if (current === generation) inFlight = undefined;
    }
  })();
  inFlight = { scope, promise };
  return structuredClone(await promise);
}

export function resetDeepgramCatalogForTests(): void {
  generation++;
  cache = undefined;
  inFlight = undefined;
}
