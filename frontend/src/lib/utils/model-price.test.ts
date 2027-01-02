import { describe, expect, it } from 'vitest';
import { formatPerMillion, modelPriceLabel, PRICE_UNKNOWN_LABEL } from './model-price';

describe('model picker prices', () => {
  it('shows both sides of a catalog price per 1M tokens', () => {
    const price = modelPriceLabel({
      costPerMInputTokens: 3,
      costPerMOutputTokens: 15,
      costPerMInputCached: 0.3,
    });
    expect(price).toEqual({
      known: true,
      label: '$3 / $15 per 1M',
      title: '$3 input · $15 output · $0.3 cached input (USD per 1M tokens, provider catalog)',
    });
  });

  it('keeps a real free price as $0, not unknown', () => {
    expect(modelPriceLabel({ costPerMInputTokens: 0, costPerMOutputTokens: 0 }).label).toBe(
      '$0 / $0 per 1M',
    );
  });

  it('says price unknown when a side is missing, the row is generic, or there is no catalog row', () => {
    expect(modelPriceLabel({ costPerMInputTokens: 3 }).label).toBe(PRICE_UNKNOWN_LABEL);
    expect(
      modelPriceLabel({ costPerMInputTokens: 3, costPerMOutputTokens: 15, isGeneric: true }).known,
    ).toBe(false);
    expect(modelPriceLabel(undefined).known).toBe(false);
    expect(
      modelPriceLabel({ costPerMInputTokens: Number.NaN, costPerMOutputTokens: 1 }).known,
    ).toBe(false);
  });

  it('trims trailing zeros and caps precision', () => {
    expect(formatPerMillion(0.075)).toBe('$0.075');
    expect(formatPerMillion(0.15)).toBe('$0.15');
    expect(formatPerMillion(150)).toBe('$150');
    expect(formatPerMillion(0.00012)).toBe('$0');
  });
});
