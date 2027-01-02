import { afterEach, describe, expect, it, mock } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getFreebuffAccountSnapshot,
  peekFreebuffAccountSnapshot,
  parseFreebuffAccountSnapshot,
  resetFreebuffAccountCacheForTests,
  type FreebuffAccountDependencies,
} from '../freebuff-account';

const roots: string[] = [];
const NOW = 1_790_000_000_000;
const TOKEN = 'synthetic-private-token';
function profile() {
  const root = mkdtempSync(join(tmpdir(), 'freebuff-account-test-'));
  roots.push(root);
  writeFileSync(join(root, 'credentials.json'), 'synthetic revision', { mode: 0o600 });
  return root;
}
function payload(balance = 150) {
  return {
    status: 'none',
    freebucks: {
      balance,
      daily: { remaining: 24, limit: 30, resetAt: '2026-10-07T07:00:00Z' },
      wallet: { balance: 6 },
      prices: { 'm-fixture': 7 },
      claimableGrantFreebucks: 20,
    },
    subscription: { tierName: 'Starter' },
    authToken: TOKEN,
    model: 'private-opaque-model-handle',
  };
}
function dependencies(fetcher: typeof fetch): FreebuffAccountDependencies {
  return { now: () => NOW, fetch: fetcher, withToken: async (_profile, use) => use(TOKEN) };
}
afterEach(() => {
  resetFreebuffAccountCacheForTests();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('Freebuck account reporting', () => {
  it('normalizes live daily allowance plus wallet reserve into provider hours', () => {
    const value = parseFreebuffAccountSnapshot(payload(), NOW);
    expect(value).toMatchObject({
      status: 'fresh',
      updatedAt: NOW,
      planType: 'Starter',
      hours: {
        balance: 30,
        daily: { remaining: 24, limit: 30, resetsAt: Date.parse('2026-10-07T07:00:00Z') },
        wallet: { balance: 6 },
        prices: { 'm-fixture': 7 },
        claimableGrantHours: 20,
      },
    });
    expect(JSON.stringify(value)).not.toContain(TOKEN);
    expect(JSON.stringify(value)).not.toContain('private-opaque');
    expect(parseFreebuffAccountSnapshot(payload(0), NOW).hours?.balance).toBe(30);
  });
  it('keeps the live balance when part of the price table is unusable', () => {
    // The provider's price table carries hidden rows Kory never lists and can
    // grow between releases. One unusable entry must not discard the account's
    // daily pool or wallet, which is what froze the meter on an old snapshot.
    const value = parseFreebuffAccountSnapshot(
      {
        ...payload(),
        freebucks: {
          ...payload().freebucks,
          prices: { 'm-fixture': 7, 'm-hidden': null, 'm-other': 'unknown' },
        },
      },
      NOW,
    );
    expect(value).toMatchObject({
      status: 'fresh',
      hours: { balance: 30, daily: { remaining: 24, limit: 30 }, prices: { 'm-fixture': 7 } },
    });
  });
  it('reads the current subscription tier id and the daily pool detail', () => {
    const value = parseFreebuffAccountSnapshot(
      {
        ...payload(),
        subscription: { tierId: 'pro' },
        freebucks: {
          ...payload().freebucks,
          planId: 'pro',
          daily: {
            remaining: 24,
            limit: 30,
            spent: 6,
            streakBonus: 15,
            resetAt: '2026-10-07T07:00:00Z',
          },
        },
      },
      NOW,
    );
    expect(value).toMatchObject({
      planType: 'pro',
      planId: 'pro',
      hours: {
        daily: { remaining: 24, limit: 30, spent: 6, streakBonus: 15 },
      },
    });
  });
  it('keeps provider-shaped per-model limits without renaming their fields', () => {
    const value = parseFreebuffAccountSnapshot(
      {
        ...payload(),
        freebucks: {
          ...payload().freebucks,
          rateLimitsByModel: {
            'm-fixture': { limit: 40, remaining: 12, resetAt: '2026-10-07T07:00:00Z' },
            'm-nested': { requests: { limit: 60, used: 20 } },
            'm-bare': 7,
            'm-bad': { limit: 'unknown' },
          },
        },
      },
      NOW,
    );
    expect(value.hours?.rateLimits).toEqual({
      'm-fixture': {
        values: { limit: 40, remaining: 12 },
        resetsAt: Date.parse('2026-10-07T07:00:00Z'),
      },
      'm-nested': { values: { 'requests.limit': 60, 'requests.used': 20 }, resetsAt: null },
      'm-bare': { values: { value: 7 }, resetsAt: null },
    });
    expect(value.hours?.rateLimits?.['m-bad']).toBeUndefined();
    expect(
      parseFreebuffAccountSnapshot(
        { ...payload(), freebucks: { ...payload().freebucks, rateLimitsByModel: ['nope'] } },
        NOW,
      ).hours?.rateLimits,
    ).toBeUndefined();
  });
  it('reads the live top-level rateLimitsByModel table', () => {
    // Observed from GET /api/v1/freebuff/session: the table sits beside
    // `freebucks`, and each row carries the provider's own entitlement fields.
    const value = parseFreebuffAccountSnapshot(
      {
        ...payload(),
        rateLimitsByModel: {
          'deepseek/deepseek-v4-flash-fast': {
            model: 'deepseek/deepseek-v4-flash-fast',
            entitlementBreakdown: { base: 5, referral: 0, streak: 0 },
            limit: 5,
            pool: 'premium',
            poolLabel: 'Premium',
            period: 'pacific_day',
            resetTimeZone: 'America/Los_Angeles',
            resetAt: '2026-12-08T08:00:00.000Z',
            windowHours: 24,
            recentCount: 0,
          },
        },
      },
      NOW,
    );
    expect(value.hours?.rateLimits).toEqual({
      'deepseek/deepseek-v4-flash-fast': {
        values: {
          'entitlementBreakdown.base': 5,
          'entitlementBreakdown.referral': 0,
          'entitlementBreakdown.streak': 0,
          limit: 5,
          windowHours: 24,
          recentCount: 0,
        },
        labels: {
          model: 'deepseek/deepseek-v4-flash-fast',
          pool: 'premium',
          poolLabel: 'Premium',
          period: 'pacific_day',
          resetTimeZone: 'America/Los_Angeles',
        },
        resetsAt: Date.parse('2026-12-08T08:00:00.000Z'),
      },
    });
  });
  it('merges a nested legacy table under the live top-level table', () => {
    const value = parseFreebuffAccountSnapshot(
      {
        ...payload(),
        rateLimitsByModel: { 'm-fixture': { limit: 9 } },
        freebucks: {
          ...payload().freebucks,
          rateLimitsByModel: { 'm-fixture': { limit: 1 }, 'm-legacy': { limit: 2 } },
        },
      },
      NOW,
    );
    expect(value.hours?.rateLimits).toEqual({
      'm-fixture': { values: { limit: 9 }, resetsAt: null },
      'm-legacy': { values: { limit: 2 }, resetsAt: null },
    });
  });
  it('ignores a non-record price table instead of rejecting the balance', () => {
    const value = parseFreebuffAccountSnapshot(
      { ...payload(), freebucks: { ...payload().freebucks, prices: ['nope'] } },
      NOW,
    );
    expect(value).toMatchObject({ status: 'fresh', hours: { balance: 30 } });
    expect(value.hours?.prices).toBeUndefined();
  });
  it('keeps absent balances unknown and rejects malformed amounts instead of inventing zero', () => {
    expect(parseFreebuffAccountSnapshot({ freebucks: null }, NOW)).toMatchObject({
      status: 'unavailable',
    });
    expect(parseFreebuffAccountSnapshot({}, NOW).hours).toBeUndefined();
    for (const balance of [-1, NaN, Infinity, '150']) {
      expect(() =>
        parseFreebuffAccountSnapshot(
          { ...payload(), freebucks: { ...payload().freebucks, balance } },
          NOW,
        ),
      ).toThrow();
    }
  });
  it('makes only a canonical-host read, caches it, and coalesces concurrent forced refreshes', async () => {
    const root = profile();
    const fetcher = mock(async (url: string, options: RequestInit) => {
      expect(url).toBe('https://www.codebuff.com/api/v1/freebuff/session');
      expect(options.method).toBe('GET');
      expect(options.body).toBeUndefined();
      expect(options.redirect).toBe('error');
      expect(new Headers(options.headers).get('Authorization')).toBe(`Bearer ${TOKEN}`);
      expect(new Headers(options.headers).get('x-freebuff-instance-id')).toBeNull();
      return Response.json(payload());
    });
    const deps = dependencies(fetcher as unknown as typeof fetch);
    const results = await Promise.all([
      getFreebuffAccountSnapshot(root, true, deps),
      getFreebuffAccountSnapshot(root, true, deps),
    ]);
    expect(results[0]).toEqual(results[1]);
    await getFreebuffAccountSnapshot(root, false, deps);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('refreshes a cached account snapshot after 30 seconds', async () => {
    const root = profile();
    let now = NOW;
    const fetcher = mock(async () => Response.json(payload()));
    const deps = {
      ...dependencies(fetcher as unknown as typeof fetch),
      now: () => now,
    };

    await getFreebuffAccountSnapshot(root, false, deps);
    now += 29_999;
    await getFreebuffAccountSnapshot(root, false, deps);
    expect(fetcher).toHaveBeenCalledTimes(1);

    now += 1;
    await getFreebuffAccountSnapshot(root, false, deps);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('only admits a fresh billing snapshot for the same login without fetching again', async () => {
    const root = profile();
    const fetcher = mock(async () => Response.json(payload()));
    const deps = { ...dependencies(fetcher as unknown as typeof fetch), now: Date.now };
    await getFreebuffAccountSnapshot(root, true, deps);
    expect(peekFreebuffAccountSnapshot(root)?.status).toBe('fresh');
    await getFreebuffAccountSnapshot(root, true, { ...deps, now: () => Date.now() - 31_000 });
    expect(peekFreebuffAccountSnapshot(root)?.status).toBe('stale');
    writeFileSync(join(root, 'credentials.json'), 'changed account revision');
    expect(peekFreebuffAccountSnapshot(root)).toBeUndefined();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('retains the last good balance as stale and negative-caches a failed probe', async () => {
    const root = profile();
    const fetcher = mock(async () => Response.json(payload()));
    const deps = dependencies(fetcher as unknown as typeof fetch);
    await getFreebuffAccountSnapshot(root, true, deps);
    fetcher.mockImplementation(async () => {
      throw new Error(`request secret ${TOKEN}`);
    });
    const failed = await getFreebuffAccountSnapshot(root, true, deps);
    expect(failed).toMatchObject({ status: 'stale', updatedAt: NOW, hours: { balance: 30 } });
    expect(JSON.stringify(failed)).not.toContain(TOKEN);
    await getFreebuffAccountSnapshot(root, false, deps);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('does not reuse a previous login balance after credential replacement or between profiles', async () => {
    const root = profile();
    const other = profile();
    const fetcher = mock(async () => Response.json(payload()));
    const deps = dependencies(fetcher as unknown as typeof fetch);
    await getFreebuffAccountSnapshot(root, true, deps);
    writeFileSync(join(root, 'credentials.json'), 'different login with a new revision');
    fetcher.mockImplementation(async () => new Response('unauthorized', { status: 401 }));
    for (const path of [root, other]) {
      const result = await getFreebuffAccountSnapshot(path, false, deps);
      expect(result.status).toBe('unavailable');
      expect(result.hours).toBeUndefined();
    }
  });
  it('a denied credential lookup is unavailable and never leaks the error', async () => {
    const fetcher = mock(async () => Response.json(payload()));
    const deps = dependencies(fetcher as unknown as typeof fetch);
    deps.withToken = async () => {
      throw new Error(TOKEN);
    };
    const result = await getFreebuffAccountSnapshot(profile(), true, deps);
    expect(result.status).toBe('unavailable');
    expect(result.hours).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(fetcher).not.toHaveBeenCalled();
  });
});
