import { randomUUID } from 'node:crypto';
import type { ProviderConfig, ModelCapabilityCatalog, ModelCapabilityRecord } from '@koryphaios/shared';

type CustomImageSettings = Partial<Pick<ProviderConfig,
  'custom' | 'disabled' | 'autoDetected' | 'adapter' | 'kind' | 'baseUrl' |
  'headers' | 'apiKey' | 'authToken' | 'activeAccountId' |
  'customImageConnectionRevision' | 'customImageDeclaration'>>;

/** Fixed existing OpenAI images transport only. No name or endpoint guessing. */
export function supportsDeclaredCustomImages(config: CustomImageSettings | undefined): boolean {
  if (!config?.custom || config.disabled || config.autoDetected || config.adapter ||
      (config.kind ?? 'openai') !== 'openai' || !config.baseUrl?.trim() ||
      Object.keys(config.headers ?? {}).length > 0 ||
      (!!config.apiKey?.trim() && !!config.authToken?.trim())) return false;
  try {
    const url = new URL(config.baseUrl);
    return ['https:', 'http:'].includes(url.protocol) && !!url.hostname &&
      !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}

/** Persisted config revision; never a digest of provider credentials. */
export function invalidateCustomImageDeclarations(config: ProviderConfig): void {
  if (!config.custom) return;
  config.customImageConnectionRevision = randomUUID();
  config.customImageDeclaration = null;
}

export function currentCustomImageDeclaration(config: CustomImageSettings | undefined): string[] {
  if (!config || !supportsDeclaredCustomImages(config)) return [];
  const declaration = config.customImageDeclaration;
  if (!declaration || !config.customImageConnectionRevision ||
      declaration.revision !== config.customImageConnectionRevision ||
      declaration.baseUrl !== config.baseUrl ||
      declaration.accountId !== config.activeAccountId ||
      !Array.isArray(declaration.models) || declaration.models.length > 128) return [];
  const ids = declaration.models;
  return ids.every(id => typeof id === 'string' && id.trim() === id && id.length > 0 &&
    id.length <= 200 && !/[\x00-\x1f\x7f]/.test(id)) && new Set(ids).size === ids.length ? ids : [];
}

export function declaredImageConflicts(record: ModelCapabilityRecord): boolean {
  return record.availability === 'excluded' ||
    record.output.state === 'conflict' || record.endpoints.state === 'conflict' ||
    (record.output.state === 'stated' && !record.output.values.includes('image')) ||
    (record.endpoints.state === 'stated' && !record.endpoints.values.includes('images'));
}

/** Unknown catalog metadata is not a contradiction to an explicit owner
 * assertion. Stale account data or provider-reported conflict is never overridden. */
export function eligibleDeclaredCustomImages(
  config: CustomImageSettings | undefined,
  catalog?: ModelCapabilityCatalog,
): string[] {
  if (catalog?.state === 'stale') return [];
  return currentCustomImageDeclaration(config).filter(id =>
    !(catalog?.models ?? []).some(record => record.id === id && declaredImageConflicts(record)),
  );
}

export function customImageDeclarationView(config: ProviderConfig) {
  return {
    revision: config.customImageConnectionRevision ?? null,
    ...(config.activeAccountId ? { accountId: config.activeAccountId } : {}),
    models: currentCustomImageDeclaration(config),
    supported: supportsDeclaredCustomImages(config),
  };
}
export type CustomImageDeclarationInput = {
  expectedRevision: string | null; accountId?: string; models: string[];
};

/** Synchronous guarded preference replacement, not a connection or inference probe. */
export function replaceCustomImageDeclaration(
  config: ProviderConfig,
  input: CustomImageDeclarationInput,
  catalog?: ModelCapabilityCatalog,
): { ok: true } | { ok: false; reason: 'unsupported' | 'changed' | 'invalid' | 'conflict' } {
  if (!supportsDeclaredCustomImages(config)) return { ok: false, reason: 'unsupported' };
  if (input.expectedRevision !== (config.customImageConnectionRevision ?? null) ||
      input.accountId !== config.activeAccountId) return { ok:false, reason:'changed' };
  if (!Array.isArray(input.models) || input.models.length > 128 ||
      input.models.some(id => typeof id !== 'string' || id.trim() !== id || !id ||
        id.length > 200 || /[\x00-\x1f\x7f]/.test(id)) ||
      new Set(input.models).size !== input.models.length) return { ok:false, reason:'invalid' };
  if (input.models.length && (catalog?.state === 'stale' ||
      input.models.some(id => (catalog?.models ?? []).some(record => record.id === id && declaredImageConflicts(record)))))
    return { ok:false, reason:'conflict' };
  const revision = randomUUID();
  config.customImageConnectionRevision = revision;
  config.customImageDeclaration = {
    revision, baseUrl: config.baseUrl!, ...(config.activeAccountId ? { accountId: config.activeAccountId } : {}),
    models: [...input.models],
  };
  return { ok:true };
}
