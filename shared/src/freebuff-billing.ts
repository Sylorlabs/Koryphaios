/** One model's provider-reported limit row. Numeric fields keep the provider's
 *  own names; Kory does not assign a meaning to a field the provider did not
 *  label, and nonnumeric metadata is not promoted into a limit. */
export interface FreebuffModelLimit {
  /** Finite numeric fields, flattened as `parent.child` when the provider nests them. */
  values: Record<string, number>;
  /** Short provider text fields (pool, period, timezone) under their own names. */
  labels?: Record<string, string>;
  /** Provider-reported reset time when one parses; null when none was reported. */
  resetsAt: number | null;
}

/** Secret-free, provider-reported Freebuff balances in the provider's own
 *  Freebucks unit. These are never dollar balances. */
export interface FreebuffBalance {
  /** Combined available Freebucks: daily remaining plus the wallet reserve. */
  balance: number;
  daily: {
    remaining: number;
    limit: number;
    resetsAt: number | null;
    /** Freebucks already spent from today's pool, when the account reports it. */
    spent?: number;
    /** The part of `limit` today's streak added, when the account reports it. */
    streakBonus?: number;
  };
  wallet: { balance: number };
  /** Provider-owned model metadata returned by the account endpoint. */
  prices?: Record<string, number>;
  /** Per-model numeric limit fields and reset time, keyed as the account sends them. */
  rateLimits?: Record<string, FreebuffModelLimit>;
  claimableGrantHours?: number;
  quotaExempt?: boolean;
}

export interface FreebuffAccountSnapshot {
  source: 'freebuff-account';
  status: 'fresh' | 'stale' | 'unavailable';
  updatedAt?: number;
  /** Normalized live Freebucks. The provider may call the source field `freebucks`. */
  hours?: FreebuffBalance;
  planType?: string;
  /** Provider plan identifier when the account reports one; null on the free plan. */
  planId?: string | null;
  note?: string;
}
