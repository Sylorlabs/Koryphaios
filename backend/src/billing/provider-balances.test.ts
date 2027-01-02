import { describe, expect, it } from 'bun:test';
import {
  ccodeBalanceFrom,
  coarenaBalanceFrom,
  crowllmBalanceFrom,
  isProviderBalanceCacheFresh,
  orcarouterBalanceFrom,
  PROVIDER_BALANCE_CACHE_TTL_MS,
} from './provider-balances';

describe('Coarena account usage', () => {
  it('reports the wallet and today’s allowance from the real endpoint shapes', () => {
    const balance = coarenaBalanceFrom(
      {
        object: 'credits',
        plan: 'free',
        balance_usd: 12.8,
        held_usd: 0.3,
        available_usd: 12.5,
        free_daily_usd: 5,
      },
      {
        data: {
          free: true,
          usd_per_day: 5,
          requests_per_minute_key: 30,
          requests_per_minute_account: 30,
          concurrency: 2,
          today: {
            used_usd: 1.2,
            held_usd: 0.3,
            left_usd: 3.5,
            requests: 12,
            resets_at: 1_794_700_800_000,
          },
        },
      },
    );

    expect(balance).toMatchObject({
      provider: 'coarena',
      availableUsd: 12.5,
      usedUsd: 1.2,
      plan: 'free',
      // (1.2 spent + 0.3 held) / 5 daily allowance.
      allowanceUsedPercent: 30,
      allowanceResetsAt: 1_794_700_800_000,
    });
    expect(balance.detail).toContain('$5.00/day');
    expect(balance.detail).toContain('30 req/min');
    expect(balance.detail).toContain('2 concurrent');
  });

  it('shows the daily allowance for a free account instead of a $0 wallet', () => {
    const balance = coarenaBalanceFrom(
      { object: 'credits', plan: 'free', balance_usd: 0, held_usd: 0, available_usd: 0 },
      {
        data: {
          free: true,
          usd_per_day: 5,
          today: { used_usd: 1.5, held_usd: 0, left_usd: 3.5, resets_at: 1_794_700_800_000 },
        },
      },
    );

    expect(balance.availableUsd).toBeNull();
    expect(balance.allowanceUsedPercent).toBe(30);
    expect(balance.detail).toContain('$5.00/day');
  });

  it('keeps a real zero wallet balance and never invents usage it did not receive', () => {
    const balance = coarenaBalanceFrom(
      { object: 'credits', plan: 'suspended', balance_usd: 0, held_usd: 0, available_usd: 0 },
      undefined,
    );

    expect(balance.availableUsd).toBe(0);
    expect(balance.plan).toBe('suspended');
    expect(balance.usedUsd).toBeUndefined();
    expect(balance.allowanceUsedPercent).toBeUndefined();
  });
});

describe('CrowLLM account usage', () => {
  it('uses explicit balance and usage fields when the billing routes expose them', () => {
    const balance = crowllmBalanceFrom(
      { available_usd: 7.5, plan: 'starter' },
      { total_usage: 250, total_usage_usd: 2.5 },
    );

    expect(balance).toMatchObject({
      provider: 'crowllm',
      availableUsd: 7.5,
      usedUsd: 2.5,
      plan: 'starter',
    });
    expect(balance.detail).toContain('$2.50 used this period');
  });

  it('reports a spend-cap percentage without inventing a wallet balance', () => {
    const balance = crowllmBalanceFrom(
      { hard_limit_usd: 10, system_hard_limit_usd: 20 },
      { total_usage: 250 },
    );

    expect(balance.availableUsd).toBeNull();
    expect(balance.usedUsd).toBe(2.5);
    expect(balance.allowanceUsedPercent).toBe(25);
    expect(balance.detail).toContain('$10.00 spend cap');
  });
});

describe('OrcaRouter account usage', () => {
  it('reports spendable balance and wallet detail from /v1/tools/balance', () => {
    const balance = orcarouterBalanceFrom({
      success: true,
      data: {
        wallet_usd: 12.4,
        spendable_usd: 10.5,
        agent_month_left_usd: 41.2,
        run_left_usd: 4.97,
      },
    });

    expect(balance).toMatchObject({
      provider: 'orcarouter',
      availableUsd: 10.5,
    });
    expect(balance.detail).toContain('wallet $12.40');
    expect(balance.detail).toContain('$41.20 left this month');
    expect(balance.detail).toContain('$4.97 left this run');
  });

  it('never invents a zero wallet from an empty payload', () => {
    const balance = orcarouterBalanceFrom({ success: true, data: {} });
    expect(balance.availableUsd).toBeNull();
    expect(balance.detail).toBeUndefined();
  });
});

describe('CCode account usage', () => {
  it('combines plan and topup credits and reports the operative allowance window', () => {
    const balance = ccodeBalanceFrom(
      {
        id: 'key-id',
        prefix: 'sk-lg-test',
        plan: 'pro',
        credits: { limit: 70, used: 12.5, remaining: 57.5 },
        topup_credits: { remaining: 4.5 },
        rate_limits: { requests_per_minute: 60, tokens_per_minute: null, concurrent_requests: 8 },
        expires_at: '2027-02-26T10:09:52.457Z',
      },
      {
        plan: 'pro',
        windows: {
          five_hour: {
            used: 3.5,
            limit: 14,
            remaining: 10.5,
            percent: 25,
            resets_at: '2026-11-28T15:00:00Z',
          },
          weekly: {
            used: 17.5,
            limit: 35,
            remaining: 17.5,
            percent: 50,
            resets_at: '2026-11-30T00:00:00Z',
          },
          monthly: {
            used: 12.5,
            limit: 70,
            remaining: 57.5,
            percent: 17.9,
            resets_at: '2026-12-01T00:00:00Z',
          },
        },
      },
      {
        from: '2026-10-29',
        to: '2026-11-28',
        totals: { requests: 12, input_tokens: 120_000, output_tokens: 24_000, cost: 1.25 },
        data: [],
      },
    );

    expect(balance).toMatchObject({
      provider: 'ccode',
      availableUsd: 62,
      usedUsd: 12.5,
      plan: 'pro',
      allowanceUsedPercent: 50,
    });
    expect(balance.detail).toContain('$10.50 left/5h');
    expect(balance.detail).toContain('60 req/min');
    expect(balance.detail).toContain('8 concurrent');
    expect(balance.detail).toContain('key expires 2027-02-26');
    expect(balance.detail).toContain('30d usage: $1.25 spent · 12 req · 120K in/24K out tok');
  });

  it('does not present a Free plan allowance as a zero wallet', () => {
    const balance = ccodeBalanceFrom(
      {
        plan: 'free',
        credits: { limit: 0, used: 0, remaining: 0 },
        topup_credits: { remaining: 0 },
        rate_limits: { requests_per_minute: 30, concurrent_requests: 4 },
      },
      {
        plan: 'free',
        windows: {
          five_hour: { used: 0, limit: 2, remaining: 2, percent: 0, resets_at: null },
          weekly: { used: 0, limit: 5, remaining: 5, percent: 0, resets_at: null },
          monthly: { used: 0, limit: 10, remaining: 10, percent: 0, resets_at: null },
        },
      },
    );

    expect(balance.availableUsd).toBeNull();
    expect(balance.plan).toBe('free');
    expect(balance.allowanceUsedPercent).toBe(0);
    expect(balance.detail).toContain('$10.00 left/month');
  });
});

describe('provider balance cache freshness', () => {
  it('expires after one minute or once an allowance reset window has passed', () => {
    const now = 1_760_000_000_000;
    expect(PROVIDER_BALANCE_CACHE_TTL_MS).toBe(60_000);
    expect(
      isProviderBalanceCacheFresh({ at: now - 30_000, value: { allowanceResetsAt: now + 10_000 } }, now),
    ).toBe(true);
    expect(
      isProviderBalanceCacheFresh({ at: now - 60_000, value: { allowanceResetsAt: now + 10_000 } }, now),
    ).toBe(false);
    expect(
      isProviderBalanceCacheFresh({ at: now - 5_000, value: { allowanceResetsAt: now - 1_000 } }, now),
    ).toBe(false);
  });
});
