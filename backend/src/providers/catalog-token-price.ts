import type { ModelDef } from '@koryphaios/shared';

/** A catalog rate is known only when both dimensions are finite and nonnegative.
 * It is a quote, not proof of the selected account's entitlement or bill. */
export function catalogTokenPrice(model: Pick<ModelDef, 'costPerMInputTokens' | 'costPerMOutputTokens'>): number | undefined {
  const input = model.costPerMInputTokens;
  const output = model.costPerMOutputTokens;
  if (typeof input !== 'number' || !Number.isFinite(input) || input < 0 ||
      typeof output !== 'number' || !Number.isFinite(output) || output < 0) return undefined;
  const total = input + output;
  return Number.isFinite(total) ? total : undefined;
}
