/** Per-1M-token price labels for model pickers.
 *
 * A price is shown only when the provider catalog reported both the input and
 * the output side, and the row is not a generic placeholder; this mirrors the
 * backend's `catalogPrice()` in billing/cost-awareness.ts. Anything else is
 * "price unknown": an unknown price is never rendered as $0 or guessed. */

export interface ModelPriceFields {
  costPerMInputTokens?: number;
  costPerMOutputTokens?: number;
  costPerMInputCached?: number;
  isGeneric?: boolean;
}

export type ModelPriceLabel =
  | { known: true; label: string; title: string }
  | { known: false; label: string; title: string };

export const PRICE_UNKNOWN_LABEL = 'price unknown';

function finitePrice(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** "$3", "$0.15", "$0.075": at most 3 decimals, trailing zeros trimmed. */
export function formatPerMillion(value: number): string {
  const fixed = value >= 100 ? value.toFixed(0) : value.toFixed(3);
  const trimmed = fixed.includes('.') ? fixed.replace(/0+$/, '').replace(/\.$/, '') : fixed;
  return `$${trimmed === '' ? '0' : trimmed}`;
}

export function modelPriceLabel(model: ModelPriceFields | undefined): ModelPriceLabel {
  if (
    !model ||
    model.isGeneric === true ||
    !finitePrice(model.costPerMInputTokens) ||
    !finitePrice(model.costPerMOutputTokens)
  ) {
    return {
      known: false,
      label: PRICE_UNKNOWN_LABEL,
      title: 'The provider catalog does not report a per-token price for this model.',
    };
  }
  const input = formatPerMillion(model.costPerMInputTokens);
  const output = formatPerMillion(model.costPerMOutputTokens);
  const cached = finitePrice(model.costPerMInputCached)
    ? ` · ${formatPerMillion(model.costPerMInputCached)} cached input`
    : '';
  return {
    known: true,
    label: `${input} / ${output} per 1M`,
    title: `${input} input · ${output} output${cached} (USD per 1M tokens, provider catalog)`,
  };
}
