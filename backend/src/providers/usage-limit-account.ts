/**
 * Reset hints from a provider's own account record, for the limited provider only.
 *
 * Devin and Freebuff publish their plan quota reset times on the account, not in
 * the failing response. The pure functions turn a snapshot into hints; the async
 * entry point fetches the snapshot through the same cached account readers the
 * billing views use, and never throws: a failed lookup means no account hint.
 */

import type { FreebuffAccountSnapshot } from '@koryphaios/shared';
import { discoverFreebuffAccounts } from './auth-utils';
import {
  type DevinAccountSnapshot,
  type DevinQuotaWindow,
  getDevinAccountSnapshot,
} from './devin-account';
import { getFreebuffAccountSnapshot } from './freebuff-account';
import type { UsageLimitResetHints } from './usage-limit-reset';

/**
 * Devin: the limit clears when every exhausted, visible quota window has reset.
 * A window the plan hides, or one that still has quota, does not hold the limit.
 */
export function devinAccountResetHints(
  snapshot: Pick<DevinAccountSnapshot, 'dailyQuota' | 'weeklyQuota'>,
): UsageLimitResetHints {
  const exhausted = [snapshot.dailyQuota, snapshot.weeklyQuota].filter(
    (window): window is DevinQuotaWindow & { resetAtMs: number } =>
      !!window && !window.hidden && window.remainingPercent <= 0 && window.resetAtMs !== null,
  );
  if (exhausted.length === 0) return {};
  const latestMs = Math.max(...exhausted.map((window) => window.resetAtMs));
  return { accountResetAtUnix: latestMs / 1_000 };
}

/** Freebuff: the daily allowance resets at a stated time once it is spent. */
export function freebuffAccountResetHints(
  snapshot: Pick<FreebuffAccountSnapshot, 'hours'>,
): UsageLimitResetHints {
  const daily = snapshot.hours?.daily;
  if (!daily || daily.remaining > 0 || daily.resetsAt == null) return {};
  return { accountResetAtUnix: daily.resetsAt / 1_000 };
}

export interface UsageLimitAccountDeps {
  devin: () => Promise<DevinAccountSnapshot>;
  freebuffProfileDirs: () => string[];
  freebuff: (profileDir: string) => Promise<FreebuffAccountSnapshot>;
}

const defaultDeps: UsageLimitAccountDeps = {
  devin: () => getDevinAccountSnapshot(),
  // Same selection as billing: one discovered account is unambiguous, several are not.
  freebuffProfileDirs: () => discoverFreebuffAccounts().map((account) => account.profileDir),
  freebuff: (profileDir) => getFreebuffAccountSnapshot(profileDir),
};

/** Account reset hints for the provider that hit a limit. Empty for any other provider. */
export async function accountResetHintsForProvider(
  provider: string | null | undefined,
  deps: UsageLimitAccountDeps = defaultDeps,
): Promise<UsageLimitResetHints> {
  try {
    if (provider === 'devin') return devinAccountResetHints(await deps.devin());
    if (provider === 'freebuff') {
      const profiles = deps.freebuffProfileDirs();
      if (profiles.length !== 1) return {};
      return freebuffAccountResetHints(await deps.freebuff(profiles[0]!));
    }
  } catch {
    // An account lookup is advisory. The backoff schedule covers the miss.
  }
  return {};
}
