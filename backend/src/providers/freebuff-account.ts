import { statSync } from 'node:fs';
import { join } from 'node:path';
import { withFreebuffAuthToken } from './freebuff-credentials';
import type { FreebuffAccountSnapshot, FreebuffModelLimit } from '@koryphaios/shared';
export type { FreebuffAccountSnapshot } from '@koryphaios/shared';

/** Freebuff native 0.2.16 reads these fields from GET /api/v1/freebuff/session.
 * This is an account read, never session admission, heartbeat, grant claim,
 * inference, or an SDK API-key request. The returned allowance is normalized to
 * provider-reported hours, never USD.
 */
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function amount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}
function text(value: unknown, max = 256): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= max &&
    !/[\x00-\x1f\x7f]/.test(value)
  );
}

const LIMIT_RESET_KEY = /(?:reset|renew|refresh|expire|until)/i;
const MAX_LIMIT_MODELS = 256;
const MAX_LIMIT_FIELDS = 24;
const MAX_LIMIT_LABELS = 8;

/** A numeric reset is a timestamp only when its magnitude says so; a small
 *  number is a duration or count and stays a plain reported field. */
function resetToMs(value: number): number | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  if (value >= 1e12) return value;
  if (value >= 1e9) return value * 1000;
  return null;
}

function parseLimitRow(entry: unknown): FreebuffModelLimit | undefined {
  const values: Record<string, number> = {};
  const labels: Record<string, string> = {};
  let resetsAt: number | null = null;
  const visit = (node: unknown, prefix: string, depth: number): void => {
    if (amount(node)) {
      // A bare number carries no provider field name. Keep it neutrally as
      // `value` rather than guessing that it is a limit or a remainder.
      if (depth === 0) values.value = node;
      return;
    }
    if (!record(node) || depth >= 3) return;
    for (const [key, child] of Object.entries(node)) {
      if (Object.keys(values).length >= MAX_LIMIT_FIELDS) return;
      if (!text(key, 64)) continue;
      const label = prefix ? `${prefix}.${key}` : key;
      if (amount(child)) {
        values[label] = child;
        if (LIMIT_RESET_KEY.test(key)) resetsAt = resetToMs(child);
      } else if (typeof child === 'string' && LIMIT_RESET_KEY.test(key)) {
        const parsed = Date.parse(child);
        if (Number.isFinite(parsed)) resetsAt = parsed;
        else if (Object.keys(labels).length < MAX_LIMIT_LABELS && text(child, 80))
          labels[label] = child;
      } else if (typeof child === 'string' && text(child, 80)) {
        if (Object.keys(labels).length < MAX_LIMIT_LABELS) labels[label] = child;
      } else if (record(child)) {
        visit(child, label, depth + 1);
      }
    }
  };
  visit(entry, '', 0);
  if (Object.keys(values).length === 0 && resetsAt === null) return undefined;
  return {
    values,
    ...(Object.keys(labels).length > 0 ? { labels } : {}),
    resetsAt,
  };
}

/** Accept every usable model limit row and skip only the unusable ones, so a
 *  new provider field or one malformed model cannot discard the rest. */
function parseLimitRows(value: unknown): Record<string, FreebuffModelLimit> | undefined {
  if (!record(value)) return undefined;
  const rows: Record<string, FreebuffModelLimit> = {};
  for (const [modelId, entry] of Object.entries(value).slice(0, MAX_LIMIT_MODELS)) {
    if (!text(modelId, 256)) continue;
    const row = parseLimitRow(entry);
    if (row) rows[modelId] = row;
  }
  return Object.keys(rows).length > 0 ? rows : undefined;
}

export function parseFreebuffAccountSnapshot(value: unknown, now: number): FreebuffAccountSnapshot {
  if (!record(value)) throw new Error('Invalid Freebuff account response');
  const result: FreebuffAccountSnapshot = {
    source: 'freebuff-account',
    status: 'fresh',
    updatedAt: now,
  };
  if (record(value.subscription)) {
    // Current servers send `tierId`; older ones sent `tierName`. Either is the
    // provider's own plan label, and neither is required.
    const plan = value.subscription.tierName ?? value.subscription.tierId;
    if (
      typeof plan === 'string' &&
      plan.length > 0 &&
      plan.length <= 100 &&
      !/[\x00-\x1f\x7f]/.test(plan)
    )
      result.planType = plan;
  }
  // The native endpoint has historically named this object `freebucks`, while
  // the values are the account's hour allowance. Accept an explicit `hours`
  // object too so the parser follows the provider's newer response shape.
  const fb = value.hours ?? value.freebucks;
  if (fb === undefined || fb === null) {
    result.status = 'unavailable';
    result.note = 'Freebuff did not report an hour balance for this account.';
    return result;
  }
  if (
    !record(fb) ||
    !record(fb.daily) ||
    !amount(fb.daily.remaining) ||
    !amount(fb.daily.limit) ||
    !record(fb.wallet) ||
    !amount(fb.wallet.balance)
  ) {
    throw new Error('Invalid Freebuff balance response');
  }
  if (fb.balance !== undefined && !amount(fb.balance)) {
    throw new Error('Invalid Freebuff balance response');
  }
  // Prices are presentation-only. The provider's table also carries hidden rows
  // Kory never lists, and its shape can grow between releases: one unusable
  // entry must never discard a live balance, or the account meter silently
  // freezes on the last good snapshot while the provider moves on.
  let prices: Record<string, number> | undefined;
  if (record(fb.prices) && Object.keys(fb.prices).length <= 512) {
    const parsedPrices: Record<string, number> = {};
    for (const [modelId, price] of Object.entries(fb.prices)) {
      if (!text(modelId, 256) || !amount(price)) continue;
      parsedPrices[modelId] = price;
    }
    if (Object.keys(parsedPrices).length > 0) prices = parsedPrices;
  }
  // The live endpoint sends `rateLimitsByModel` beside `freebucks`. Older
  // snapshots nested it under `freebucks`, so accept both and let the live
  // top-level table win when the provider sends both.
  const topLevelLimits = parseLimitRows(value.rateLimitsByModel ?? value.rateLimits);
  const nestedLimits = parseLimitRows(fb.rateLimitsByModel ?? fb.rateLimits);
  const rateLimits =
    topLevelLimits || nestedLimits
      ? { ...(nestedLimits ?? {}), ...(topLevelLimits ?? {}) }
      : undefined;
  const reset = typeof fb.daily.resetAt === 'string' ? Date.parse(fb.daily.resetAt) : NaN;
  const claimableGrantHours = amount(fb.claimableGrantHours)
    ? fb.claimableGrantHours
    : amount(fb.claimableGrantFreebucks)
      ? fb.claimableGrantFreebucks
      : undefined;
  if (typeof fb.planId === 'string' || fb.planId === null) result.planId = fb.planId;
  result.hours = {
    // Do not trust or hardcode a nominal daily allowance. The live total is
    // the provider's remaining daily allowance plus the wallet reserve.
    balance: fb.daily.remaining + fb.wallet.balance,
    daily: {
      remaining: fb.daily.remaining,
      limit: fb.daily.limit,
      resetsAt: Number.isFinite(reset) ? reset : null,
      ...(amount(fb.daily.spent) ? { spent: fb.daily.spent } : {}),
      ...(amount(fb.daily.streakBonus) ? { streakBonus: fb.daily.streakBonus } : {}),
    },
    wallet: { balance: fb.wallet.balance },
    ...(prices ? { prices } : {}),
    ...(rateLimits ? { rateLimits } : {}),
    ...(claimableGrantHours !== undefined ? { claimableGrantHours } : {}),
    ...(typeof fb.quotaExempt === 'boolean' ? { quotaExempt: fb.quotaExempt } : {}),
  };
  return result;
}

const cache = new Map<
  string,
  {
    revision: string;
    attemptedAt: number;
    value: FreebuffAccountSnapshot;
    inFlight?: Promise<FreebuffAccountSnapshot>;
  }
>();
export const FREEBUFF_ACCOUNT_TTL_MS = 30_000;
export interface FreebuffAccountDependencies {
  fetch: typeof fetch;
  withToken: typeof withFreebuffAuthToken;
  now: () => number;
}

export async function getFreebuffAccountSnapshot(
  profileDir: string,
  force = false,
  dependencies: FreebuffAccountDependencies = {
    fetch,
    withToken: withFreebuffAuthToken,
    now: Date.now,
  },
): Promise<FreebuffAccountSnapshot> {
  let revision: string;
  try {
    const stat = statSync(join(profileDir, 'credentials.json'));
    revision = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    cache.delete(profileDir);
    return {
      source: 'freebuff-account',
      status: 'unavailable',
      note: 'Freebuff CLI login is required. Run "freebuff login" and refresh billing.',
    };
  }
  const previous = cache.get(profileDir);
  const existing = previous?.revision === revision ? previous : undefined;
  if (existing?.inFlight) return existing.inFlight;
  if (!force && existing && dependencies.now() - existing.attemptedAt < FREEBUFF_ACCOUNT_TTL_MS)
    return existing.value;
  const state = existing ?? {
    revision,
    attemptedAt: 0,
    value: { source: 'freebuff-account' as const, status: 'unavailable' as const },
  };
  state.attemptedAt = dependencies.now();
  const signal = AbortSignal.timeout(65_000); // Includes the bounded OS consent lookup.
  state.inFlight = dependencies
    .withToken(
      profileDir,
      async (token) => {
        const response = await dependencies.fetch(
          'https://www.codebuff.com/api/v1/freebuff/session',
          {
            method: 'GET',
            headers: {
              Authorization: `Bearer ${token}`,
              'x-fb-timezone': Intl.DateTimeFormat().resolvedOptions().timeZone,
            },
            signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
            redirect: 'error',
          },
        );
        if (!response.ok) throw new Error('Freebuff account request failed');
        return parseFreebuffAccountSnapshot(await response.json(), dependencies.now());
      },
      signal,
    )
    .then((value) => {
      state.value = value;
      return value;
    })
    .catch(() => {
      // Never forward fetch/child errors, response bodies, headers, or tokens.
      state.value = {
        ...state.value,
        status: state.value.hours ? 'stale' : 'unavailable',
        note: 'Freebuff hour refresh failed. Check the CLI login and Keychain access, then refresh billing.',
      };
      return state.value;
    })
    .finally(() => {
      state.inFlight = undefined;
    });
  cache.set(profileDir, state);
  return state.inFlight;
}

/** The last snapshot already held in memory. Never triggers a network request
 *  or a Keychain prompt, so admission can check it without slowing a turn. */
export function peekFreebuffAccountSnapshot(
  profileDir: string,
): FreebuffAccountSnapshot | undefined {
  const cached = cache.get(profileDir);
  if (!cached) return undefined;
  // A turn reads the cache independently of the billing refresh. A replaced
  // login or expired balance must never block admission on the old account.
  try {
    const stat = statSync(join(profileDir, 'credentials.json'));
    if (cached.revision !== `${stat.ino}:${stat.size}:${stat.mtimeMs}`) return undefined;
  } catch {
    return undefined;
  }
  const snapshot = cached.value;
  if (
    snapshot.status === 'fresh' &&
    (!snapshot.updatedAt || Date.now() - snapshot.updatedAt >= FREEBUFF_ACCOUNT_TTL_MS)
  )
    return { ...snapshot, status: 'stale' };
  return snapshot;
}

export function resetFreebuffAccountCacheForTests(): void {
  cache.clear();
}
