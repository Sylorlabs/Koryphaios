import { isValidProvider, type SessionComposerControls } from '@koryphaios/shared';

const ALLOWED_KEYS = new Set([
  'revision',
  'provider',
  'model',
  'accountId',
  'reasoningLevel',
  'fastMode',
  'speedTier',
  'modelParameters',
  'fusion',
  'contextWindow',
]);
const PARAMETERS = new Set([
  'temperature',
  'top_p',
  'top_k',
  'min_p',
  'top_a',
  'frequency_penalty',
  'presence_penalty',
  'repetition_penalty',
  'seed',
  'max_tokens',
  'verbosity',
]);
const isString = (value: unknown, max = 300): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= max &&
  value.trim() === value &&
  !/[\u0000-\u001f\u007f]/.test(value);
const asObject = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export function sanitizeComposerControls(value: unknown): SessionComposerControls | undefined {
  const data = asObject(value);
  if (!data || Object.keys(data).some((key) => !ALLOWED_KEYS.has(key))) return undefined;
  if (
    typeof data.revision !== 'number' ||
    !Number.isSafeInteger(data.revision) ||
    data.revision < 1
  )
    return undefined;
  if (
    !isString(data.provider, 128) ||
    !(isValidProvider(data.provider) || /^(custom|acp):[a-z0-9-]+$/i.test(data.provider))
  )
    return undefined;
  if (!isString(data.model) || data.model === 'auto') return undefined;
  if (data.accountId !== undefined && !isString(data.accountId, 256)) return undefined;
  if (data.reasoningLevel !== undefined && !isString(data.reasoningLevel, 80)) return undefined;
  if (data.fastMode !== undefined && typeof data.fastMode !== 'boolean') return undefined;
  if (data.speedTier !== undefined && data.speedTier !== null && !isString(data.speedTier, 64))
    return undefined;
  if (
    data.contextWindow !== undefined &&
    (typeof data.contextWindow !== 'number' ||
      !Number.isSafeInteger(data.contextWindow) ||
      data.contextWindow <= 0)
  )
    return undefined;
  if (data.modelParameters !== undefined) {
    const params = asObject(data.modelParameters);
    if (
      !params ||
      Object.entries(params).some(
        ([key, val]) =>
          !PARAMETERS.has(key) ||
          !(typeof val === 'number' ? Number.isFinite(val) : isString(val, 64)),
      )
    )
      return undefined;
  }
  if (data.fusion !== undefined) {
    const fusion = asObject(data.fusion);
    if (
      !fusion ||
      Object.keys(fusion).some(
        (key) => !['lead', 'leadEffort', 'leadFast', 'sidekick', 'sidekickEffort'].includes(key),
      ) ||
      !isString(fusion.lead) ||
      !isString(fusion.leadEffort, 64) ||
      typeof fusion.leadFast !== 'boolean' ||
      !isString(fusion.sidekick) ||
      (fusion.sidekickEffort !== null && !isString(fusion.sidekickEffort, 64))
    )
      return undefined;
  }
  return structuredClone(data) as unknown as SessionComposerControls;
}
