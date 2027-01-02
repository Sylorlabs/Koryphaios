import type { ProviderConfig } from '@koryphaios/shared';
import {
  capabilityScope,
  emptyCapabilityCatalog,
  mergeCapabilityRows,
  readModelCapability,
  type ModelCapabilityCatalog,
  type ModelCapabilityRecord,
} from './model-capability-catalog';
import { isModelListCacheFresh } from './model-list-cache';

export class NativeCatalogSnapshot {
  private catalog: ModelCapabilityCatalog = emptyCapabilityCatalog('not-integrated');
  private scope?: string;
  begin(config: ProviderConfig): string {
    this.scope = capabilityScope(config);
    this.catalog = emptyCapabilityCatalog('pending');
    return this.scope;
  }
  commit(scope: string, config: ProviderConfig, models: ModelCapabilityRecord[]): void {
    if (scope !== this.scope || scope !== capabilityScope(config)) return;
    const dedup = new Map<string, ModelCapabilityRecord>();
    for (const row of models) {
      const prior = dedup.get(row.id);
      dedup.set(row.id, prior ? mergeCapabilityRows(prior, row) : row);
    }
    this.catalog = { state: 'fresh', observedAt: Date.now(), models: [...dedup.values()] };
  }
  fail(scope: string): void {
    if (this.scope === scope) this.catalog = emptyCapabilityCatalog('unavailable');
  }
  read(config: ProviderConfig, expected: ProviderConfig, ttlMs?: number): ModelCapabilityCatalog {
    const scope = capabilityScope(config);
    if (
      config.disabled ||
      scope !== capabilityScope(expected) ||
      (this.scope && this.scope !== scope)
    )
      return emptyCapabilityCatalog('stale');
    if (this.catalog.observedAt && !isModelListCacheFresh(this.catalog.observedAt, ttlMs))
      return emptyCapabilityCatalog('stale');
    return structuredClone(this.catalog);
  }
}

function object(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

export function readGoogleModel(raw: unknown): ModelCapabilityRecord | undefined {
  const row = object(raw);
  if (typeof row.name !== 'string' || !/^models\/[^/]+$/.test(row.name) || row.name.length > 512)
    return;
  const id = row.name.slice(7);
  const result = readModelCapability({ ...row, display_name: row.displayName }, id);
  // Documented scalar configuration defaults are positive evidence only.
  // generateContent is multimodal; method names alone do not prove output type.
  if (result.parameters.state === 'unknown') {
    const values = Object.entries({
      temperature: row.temperature,
      top_p: row.topP,
      top_k: row.topK,
    })
      .filter(
        (entry): entry is [string, number] =>
          typeof entry[1] === 'number' && Number.isFinite(entry[1]),
      )
      .map(([name, defaultValue]) => ({ name, defaultValue }));
    if (values.length) result.parameters = { state: 'stated', values, partial: true };
  }
  return result;
}

export function readAnthropicModel(raw: unknown): ModelCapabilityRecord | undefined {
  const row = object(raw);
  if (typeof row.id !== 'string' || !row.id.trim() || row.id.length > 512) return;
  const result = readModelCapability(row, row.id);
  const caps = object(row.capabilities);
  // These are specific affirmative input capabilities, not a complete modality list.
  const values = [
    ['image', caps.image_input],
    ['pdf', caps.pdf_input],
  ] as const;
  const positive = values.filter(([, cap]) => object(cap).supported === true).map(([name]) => name);
  const negative = values
    .filter(([, cap]) => object(cap).supported === false)
    .map(([name]) => name);
  if (
    result.input.state === 'stated' &&
    (negative.some(
      (name) => result.input.state === 'stated' && result.input.values.includes(name),
    ) ||
      (!result.input.partial &&
        positive.some(
          (name) => result.input.state === 'stated' && !result.input.values.includes(name),
        )))
  )
    result.input = { state: 'conflict' };
  else if (result.input.state === 'unknown' && positive.length)
    result.input = { state: 'stated', values: positive, partial: true };
  // The list schema does not itself assert output modalities for each row.
  // Do not interpret a custom Anthropic-shaped gateway as the Claude family.
  if (row.lifecycle === 'retired') result.availability = 'excluded';
  return result;
}
