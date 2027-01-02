import { createHash } from 'node:crypto';
// Live account balances — only providers that expose a balance to a normal
// API key are probed (verified July–Sept 2026): OpenRouter, DeepSeek,
// Moonshot/Kimi, DeepInfra, SiliconFlow, Novita, Vultr, DigitalOcean.
// Token Harbor publishes no wallet endpoint, but it does report its live
// free-tier allowance on inference responses, so that one is read from the
// gateway's own X-TH-* headers rather than a fabricated quota.
// Everything else has no key-based endpoint: OpenAI needs a session or admin
// key, xAI needs a management key + team id, Fireworks balance is an internal
// gRPC method, Together billing needs org scope, Anthropic/Google/Groq/Cohere/
// Mistral expose nothing, voice providers report characters (not USD), and
// cloud/enterprise providers need separate IAM. Failures are per-provider and
// resolve to null, so an unsupported provider never breaks the billing view.

export interface ProviderBalance {
  provider: string;
  /** USD available; null when the provider reported something unparseable. */
  availableUsd: number | null;
  /** Lifetime/period usage USD when the endpoint reports it (OpenRouter). */
  usedUsd?: number;
  detail?: string;
  /** Provider-reported plan tier when it exposes one (Token Harbor). */
  plan?: string;
  /** 0–100 share of the provider's free allowance already consumed. */
  allowanceUsedPercent?: number;
  /** Unix-ms when the provider says the free allowance window resets. */
  allowanceResetsAt?: number;
  fetchedAt: number;
}

const cache = new Map<string, { at: number; value: ProviderBalance }>();
const inFlight = new Map<string, Promise<ProviderBalance | null>>();
const failures = new Map<string, { at: number; error: string }>();
export const PROVIDER_BALANCE_CACHE_TTL_MS = 60_000;
const CACHE_TTL_MS = PROVIDER_BALANCE_CACHE_TTL_MS;
const FAILURE_BACKOFF_MS = 15_000;
const TIMEOUT_MS = 6_000;

/** A cached balance is fresh only inside its TTL and before any reported
 *  allowance reset timestamp has elapsed. */
export function isProviderBalanceCacheFresh(
  hit: { at: number; value: Pick<ProviderBalance, 'allowanceResetsAt'> } | undefined,
  now: number,
): boolean {
  if (!hit || now - hit.at >= CACHE_TTL_MS) return false;
  if (hit.value.allowanceResetsAt != null && hit.value.allowanceResetsAt <= now) return false;
  return true;
}

async function getJson(url: string, headers: Record<string, string>): Promise<unknown> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!res.ok) throw new Error(`${res.status}`);
  return res.json();
}

type Fetcher = (apiKey: string) => Promise<ProviderBalance>;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function asTimestampMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/**
 * Build one balance row from Coarena's two real account endpoints.
 *
 * `/credits` is a top-level object (`available_usd`, `held_usd`, `plan`), while
 * `/limits` wraps its payload in `data` and reports today's spend, the daily
 * allowance and the account's rate limits. Either endpoint may fail without
 * inventing the other one's numbers. `available_usd` is server-authoritative;
 * held funds are never subtracted from it a second time.
 */
export function coarenaBalanceFrom(credits: unknown, limits: unknown): ProviderBalance {
  const credit = asRecord(credits) ?? {};
  const limitsRoot = asRecord(limits);
  const limitData = asRecord(limitsRoot?.data) ?? limitsRoot ?? {};
  const today = asRecord(limitData.today) ?? {};

  const balance = asNumber(credit.balance_usd);
  const held = asNumber(credit.held_usd);
  const available =
    asNumber(credit.available_usd) ??
    (balance !== undefined && held !== undefined ? Math.max(0, balance - held) : balance);

  const used = asNumber(today.used_usd);
  const heldToday = asNumber(today.held_usd);
  const dailyLimit = asNumber(limitData.usd_per_day) ?? asNumber(credit.free_daily_usd);
  const left =
    asNumber(today.left_usd) ??
    (dailyLimit !== undefined && used !== undefined
      ? Math.max(0, dailyLimit - used - (heldToday ?? 0))
      : undefined);
  const effective = used !== undefined ? used + (heldToday ?? 0) : undefined;

  let allowanceUsedPercent: number | undefined;
  if (dailyLimit !== undefined) {
    if (dailyLimit === 0) allowanceUsedPercent = 100;
    else if (effective !== undefined) {
      allowanceUsedPercent = Math.min(100, Math.max(0, (effective / dailyLimit) * 100));
    }
  }

  const plan =
    typeof credit.plan === 'string' ? credit.plan : limitData.free === true ? 'free' : undefined;
  const resetsAt = asTimestampMs(today.resets_at);
  const rpm =
    asNumber(limitData.requests_per_minute_key) ?? asNumber(limitData.requests_per_minute_account);
  const concurrency = asNumber(limitData.concurrency);
  const detail = [
    dailyLimit !== undefined ? `$${dailyLimit.toFixed(2)}/day` : undefined,
    left !== undefined ? `$${left.toFixed(2)} left today` : undefined,
    rpm !== undefined ? `${rpm} req/min` : undefined,
    concurrency !== undefined ? `${concurrency} concurrent` : undefined,
  ].filter((part): part is string => !!part);

  // A free account has no purchased wallet, so `available_usd` is 0 while its
  // real entitlement is the daily allowance. Showing $0.00 would hide the
  // usage the user actually has; leave the wallet unknown so the billing card
  // renders the allowance percentage instead.
  const availableForDisplay =
    plan === 'free' && available === 0 && dailyLimit !== undefined ? null : available;

  return {
    provider: 'coarena',
    availableUsd: availableForDisplay ?? null,
    ...(used !== undefined ? { usedUsd: used } : {}),
    ...(plan ? { plan } : {}),
    ...(allowanceUsedPercent !== undefined ? { allowanceUsedPercent } : {}),
    ...(resetsAt !== undefined ? { allowanceResetsAt: resetsAt } : {}),
    ...(detail.length ? { detail: detail.join(' · ') } : {}),
    fetchedAt: Date.now(),
  };
}

/**
 * Build one balance row from CrowLLM's standard One API billing routes.
 *
 * The routes answered 401 unauthenticated, but their authenticated payloads
 * are not documented and were not live-verified. Parse only explicit fields:
 * a remaining/balance value is never inferred from a spend cap, and
 * `total_usage` is the One API cent value. If only a spend cap and usage are
 * available, report the percentage of that cap rather than pretending it is a
 * wallet balance.
 */
export function crowllmBalanceFrom(subscription: unknown, usage: unknown): ProviderBalance {
  const subRoot = asRecord(subscription);
  const sub = asRecord(subRoot?.data) ?? subRoot ?? {};
  const usageRoot = asRecord(usage);
  const usageData = asRecord(usageRoot?.data) ?? usageRoot ?? {};

  const explicitAvailable =
    asNumber(sub.available_usd) ??
    asNumber(sub.balance_usd) ??
    asNumber(sub.remaining_usd) ??
    asNumber(usageData.remaining_usd);

  const totalUsage = asNumber(usageData.total_usage);
  const totalUsageUsd = asNumber(usageData.total_usage_usd);
  const used =
    totalUsageUsd ??
    (totalUsage !== undefined ? totalUsage / 100 : undefined) ??
    asNumber(sub.used_usd);

  const hardLimit =
    asNumber(sub.hard_limit_usd) ??
    asNumber(sub.system_hard_limit_usd) ??
    asNumber(sub.soft_limit_usd);
  const plan = typeof sub.plan === 'string' && sub.plan.trim() ? sub.plan.trim() : undefined;

  let allowanceUsedPercent: number | undefined;
  if (hardLimit !== undefined && hardLimit > 0 && used !== undefined) {
    allowanceUsedPercent = Math.min(100, Math.max(0, (used / hardLimit) * 100));
  }

  const detail = [
    used !== undefined ? `$${used.toFixed(2)} used this period` : undefined,
    hardLimit !== undefined ? `$${hardLimit.toFixed(2)} spend cap` : undefined,
  ].filter((part): part is string => !!part);

  return {
    provider: 'crowllm',
    availableUsd: explicitAvailable ?? null,
    ...(used !== undefined ? { usedUsd: used } : {}),
    ...(plan ? { plan } : {}),
    ...(allowanceUsedPercent !== undefined ? { allowanceUsedPercent } : {}),
    ...(detail.length ? { detail: detail.join(' · ') } : {}),
    fetchedAt: Date.now(),
  };
}

/**
 * Build one balance row from CCode's real `/v1/key` and `/v1/limits` payloads.
 *
 * `/key` separates plan credits from usage-credit topups; both are dollar
 * amounts the same key can spend, so the displayed available total is their
 * sum only when the endpoint actually reported one of them. `/limits` reports
 * the 5-hour, weekly and monthly allowance windows. The highest consumed
 * percentage is the operative allowance pressure, while the detail text keeps
 * each window distinct instead of collapsing provider state into a guess.
 */
export function ccodeBalanceFrom(
  keyPayload: unknown,
  limitsPayload: unknown,
  usagePayload?: unknown,
): ProviderBalance {
  const key = asRecord(keyPayload) ?? {};
  const credits = asRecord(key.credits) ?? {};
  const topup = asRecord(key.topup_credits) ?? {};
  const rateLimits = asRecord(key.rate_limits) ?? {};
  const limitsRoot = asRecord(limitsPayload) ?? {};
  const windows = asRecord(limitsRoot.windows) ?? {};

  const planCreditsRemaining = asNumber(credits.remaining);
  const topupRemaining = asNumber(topup.remaining);
  const availableParts = [planCreditsRemaining, topupRemaining].filter(
    (value): value is number => value !== undefined,
  );
  const available = availableParts.length
    ? availableParts.reduce((total, value) => total + value, 0)
    : undefined;
  const used = asNumber(credits.used);
  const plan =
    asRecord(key.plan) === undefined && typeof key.plan === 'string' ? key.plan : undefined;

  type WindowRow = {
    label: string;
    used?: number;
    limit?: number;
    remaining?: number;
    percent?: number;
    resetsAt?: number;
  };
  const rows: WindowRow[] = [
    ['five_hour', '5h'],
    ['weekly', 'week'],
    ['monthly', 'month'],
  ].map(([keyName, label]) => {
    const row = asRecord(windows[keyName]) ?? {};
    const usedValue = asNumber(row.used);
    const limit = asNumber(row.limit);
    const percent =
      asNumber(row.percent) ??
      (limit !== undefined && limit > 0 && usedValue !== undefined
        ? (usedValue / limit) * 100
        : undefined);
    return {
      label,
      used: usedValue,
      limit,
      remaining: asNumber(row.remaining),
      percent,
      resetsAt: asTimestampMs(row.resets_at),
    };
  });

  const operative = rows
    .filter((row) => row.percent !== undefined)
    .sort((a, b) => (b.percent ?? 0) - (a.percent ?? 0))[0];
  const allowanceUsedPercent =
    operative?.percent !== undefined ? Math.min(100, Math.max(0, operative.percent)) : undefined;
  const resetCandidates = rows
    .filter(
      (row) =>
        row.resetsAt !== undefined &&
        row.resetsAt > Date.now() &&
        (operative === undefined || row.label === operative.label || (row.percent ?? 0) >= 100),
    )
    .map((row) => row.resetsAt!)
    .sort((a, b) => a - b);
  const allowanceResetsAt = resetCandidates[0];

  const rpm = asNumber(rateLimits.requests_per_minute);
  const concurrency = asNumber(rateLimits.concurrent_requests);
  const expiresAt = asTimestampMs(key.expires_at);
  const usageRoot = asRecord(usagePayload) ?? {};
  const usageTotals = asRecord(usageRoot.totals) ?? {};
  const usageCost = asNumber(usageTotals.cost);
  const usageRequests = asNumber(usageTotals.requests);
  const usageInput = asNumber(usageTotals.input_tokens);
  const usageOutput = asNumber(usageTotals.output_tokens);
  const compactTokens = (value: number): string => {
    if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(1))}M`;
    if (value >= 1_000) return `${Number((value / 1_000).toFixed(1))}K`;
    return String(Math.round(value));
  };
  const usageParts = [
    usageCost !== undefined ? `$${usageCost.toFixed(2)} spent` : undefined,
    usageRequests !== undefined ? `${usageRequests} req` : undefined,
    usageInput !== undefined && usageOutput !== undefined
      ? `${compactTokens(usageInput)} in/${compactTokens(usageOutput)} out tok`
      : undefined,
  ].filter((part): part is string => !!part);
  let usageLabel = 'usage';
  if (typeof usageRoot.from === 'string' && typeof usageRoot.to === 'string') {
    const from = Date.parse(usageRoot.from);
    const to = Date.parse(usageRoot.to);
    if (Number.isFinite(from) && Number.isFinite(to) && to >= from) {
      usageLabel = `${Math.max(1, Math.round((to - from) / 86_400_000))}d usage`;
    }
  }
  const detail = [
    ...rows.flatMap((row) => {
      if (row.limit === undefined && row.remaining === undefined) return [];
      const remaining =
        row.remaining ??
        (row.limit !== undefined && row.used !== undefined
          ? Math.max(0, row.limit - row.used)
          : undefined);
      return [
        remaining !== undefined
          ? `$${remaining.toFixed(2)} left/${row.label}`
          : `$${row.limit!.toFixed(2)}/${row.label}`,
      ];
    }),
    rpm !== undefined ? `${rpm} req/min` : undefined,
    concurrency !== undefined ? `${concurrency} concurrent` : undefined,
    expiresAt !== undefined
      ? `key expires ${new Date(expiresAt).toISOString().slice(0, 10)}`
      : undefined,
    usageParts.length ? `${usageLabel}: ${usageParts.join(' · ')}` : undefined,
  ].filter((part): part is string => !!part);

  // A Free plan's external model catalog is empty by design, but the account
  // still has in-app dollar allowances. If the wallet fields are zero while a
  // monthly/weekly allowance exists, leave the wallet unknown so the billing
  // card renders the real allowance pressure rather than a misleading $0.
  const hasAllowance = rows.some((row) => (row.limit ?? 0) > 0);
  const availableForDisplay =
    plan === 'free' && available === 0 && hasAllowance ? null : (available ?? null);

  return {
    provider: 'ccode',
    availableUsd: availableForDisplay,
    ...(used !== undefined ? { usedUsd: used } : {}),
    ...(plan ? { plan } : {}),
    ...(allowanceUsedPercent !== undefined ? { allowanceUsedPercent } : {}),
    ...(allowanceResetsAt !== undefined ? { allowanceResetsAt } : {}),
    ...(detail.length ? { detail: detail.join(' · ') } : {}),
    fetchedAt: Date.now(),
  };
}

/**
 * Build one balance row from OrcaRouter's `GET /v1/tools/balance` payload:
 * `{ success, data: { wallet_usd, spendable_usd, agent_month_left_usd?,
 * run_left_usd? } }`. `spendable_usd` is the amount a request can spend right
 * now (wallet plus credit line capped by the key's remaining quota), so it is
 * the displayed available figure; the workspace wallet and optional caps stay
 * in the detail text. A failed or missing field never becomes a zero wallet.
 */
export function orcarouterBalanceFrom(payload: unknown): ProviderBalance {
  const root = asRecord(payload);
  const data = asRecord(root?.data) ?? root ?? {};
  const wallet = asNumber(data.wallet_usd);
  const spendable = asNumber(data.spendable_usd) ?? wallet;
  const agentMonth = asNumber(data.agent_month_left_usd);
  const runLeft = asNumber(data.run_left_usd);
  const detail = [
    wallet !== undefined ? `wallet $${wallet.toFixed(2)}` : undefined,
    agentMonth !== undefined ? `$${agentMonth.toFixed(2)} left this month` : undefined,
    runLeft !== undefined ? `$${runLeft.toFixed(2)} left this run` : undefined,
  ].filter((part): part is string => !!part);
  return {
    provider: 'orcarouter',
    availableUsd: spendable ?? null,
    ...(detail.length ? { detail: detail.join(' · ') } : {}),
    fetchedAt: Date.now(),
  };
}

const FETCHERS: Record<string, Fetcher> = {
  // GET /v1/tools/balance → { success, data: { wallet_usd, spendable_usd } }.
  // OrcaRouter reports what the key can spend right now; parse only those
  // explicit fields and never invent a zero wallet on failure.
  orcarouter: async (key) => {
    const payload = await getJson('https://api.orcarouter.ai/v1/tools/balance', {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      'User-Agent': 'Koryphaios/1.0',
    });
    return orcarouterBalanceFrom(payload);
  },
  // GET /api/v1/credits → { data: { total_credits, total_usage } }
  openrouter: async (key) => {
    const j = (await getJson('https://openrouter.ai/api/v1/credits', {
      Authorization: `Bearer ${key}`,
    })) as { data?: { total_credits?: number; total_usage?: number } };
    const credits = j.data?.total_credits;
    const usage = j.data?.total_usage;
    return {
      provider: 'openrouter',
      availableUsd: credits != null && usage != null ? credits - usage : null,
      usedUsd: usage,
      fetchedAt: Date.now(),
    };
  },
  // GET /user/balance → { balance_infos: [{ currency, total_balance }] }
  deepseek: async (key) => {
    const j = (await getJson('https://api.deepseek.com/user/balance', {
      Authorization: `Bearer ${key}`,
    })) as { balance_infos?: Array<{ currency?: string; total_balance?: string }> };
    const usd = j.balance_infos?.find((b) => b.currency === 'USD') ?? j.balance_infos?.[0];
    const v = usd?.total_balance != null ? Number(usd.total_balance) : NaN;
    return {
      provider: 'deepseek',
      availableUsd: Number.isFinite(v) ? v : null,
      detail: usd?.currency,
      fetchedAt: Date.now(),
    };
  },
  // GET /v1/users/me/balance → { data: { available_balance } }
  moonshot: async (key) => {
    const j = (await getJson('https://api.moonshot.ai/v1/users/me/balance', {
      Authorization: `Bearer ${key}`,
    })) as { data?: { available_balance?: number } };
    const v = j.data?.available_balance;
    return {
      provider: 'moonshot',
      availableUsd: typeof v === 'number' ? v : null,
      fetchedAt: Date.now(),
    };
  },
  // GET /v1/me?checklist=true → { checklist: { stripe_balance } } (negative = funds)
  deepinfra: async (key) => {
    const j = (await getJson('https://api.deepinfra.com/v1/me?checklist=true', {
      Authorization: `Bearer ${key}`,
    })) as { checklist?: { stripe_balance?: number } };
    const raw = j.checklist?.stripe_balance;
    return {
      provider: 'deepinfra',
      availableUsd: typeof raw === 'number' ? Math.max(0, -raw) : null,
      fetchedAt: Date.now(),
    };
  },
  // GET /v1/user/info → { data: { totalBalance: "88.88" } } (USD string)
  siliconflow: async (key) => {
    const j = (await getJson('https://api.siliconflow.cn/v1/user/info', {
      Authorization: `Bearer ${key}`,
    })) as { data?: { totalBalance?: string; balance?: string } };
    const raw = j.data?.totalBalance ?? j.data?.balance;
    const v = raw != null ? Number(raw) : NaN;
    return {
      provider: 'siliconflow',
      availableUsd: Number.isFinite(v) ? v : null,
      fetchedAt: Date.now(),
    };
  },
  // GET /openapi/v1/billing/balance/detail → { availableBalance: "1000000" }
  // (unit is 1/10000 USD, so 10000 = $1.00)
  'novita-ai': async (key) => {
    const j = (await getJson('https://api.novita.ai/openapi/v1/billing/balance/detail', {
      Authorization: `Bearer ${key}`,
    })) as { availableBalance?: string };
    const v = j.availableBalance != null ? Number(j.availableBalance) / 10_000 : NaN;
    return {
      provider: 'novita-ai',
      availableUsd: Number.isFinite(v) ? v : null,
      fetchedAt: Date.now(),
    };
  },
  // GET /v2/account → { account: { balance, pending_charges } }
  // (negative balance = credit; pending charges are unbilled usage)
  vultr: async (key) => {
    const j = (await getJson('https://api.vultr.com/v2/account', {
      Authorization: `Bearer ${key}`,
    })) as { account?: { balance?: number; pending_charges?: number } };
    const balance = j.account?.balance;
    const pending = j.account?.pending_charges ?? 0;
    return {
      provider: 'vultr',
      availableUsd: typeof balance === 'number' ? Math.max(0, -balance - pending) : null,
      detail: typeof balance === 'number' ? `pending $${pending.toFixed(2)}` : undefined,
      fetchedAt: Date.now(),
    };
  },
  // Token Harbor has no key-based wallet endpoint. Its gateway does report the
  // live free allowance on every inference response, so read those headers
  // from a one-token :free call instead of inventing a quota. The free model id
  // is taken from the live catalog, never hardcoded, because the lineup rotates.
  tokenharbor: async (key) => {
    // One abort budget covers both requests, so a slow catalog cannot push the
    // billing probe past its own timeout.
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const catalogResponse = await fetch('https://tokenharbor.ai/v1/models', {
      headers: { Authorization: `Bearer ${key}` },
      signal,
    });
    if (!catalogResponse.ok) throw new Error(`${catalogResponse.status}`);
    const catalog = (await catalogResponse.json()) as { data?: Array<{ id?: unknown }> };
    const freeModel = catalog.data?.find(
      (entry): entry is { id: string } =>
        typeof entry?.id === 'string' && entry.id.endsWith(':free'),
    )?.id;
    if (!freeModel) throw new Error('No free model published');

    const response = await fetch('https://tokenharbor.ai/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: freeModel,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
        stream: false,
      }),
      signal,
    });

    const plan = response.headers.get('x-th-plan')?.trim();
    const used = Number.parseFloat(response.headers.get('x-th-free-used-pct') ?? '');
    const reset = Date.parse(response.headers.get('x-th-free-resets') ?? '');
    const allowanceExhausted = response.status === 429 && Number.isFinite(used);
    if (!response.ok && !allowanceExhausted) throw new Error(`${response.status}`);
    await response.text();

    return {
      provider: 'tokenharbor',
      availableUsd: null,
      ...(plan ? { plan } : {}),
      ...(Number.isFinite(used) ? { allowanceUsedPercent: Math.min(100, Math.max(0, used)) } : {}),
      ...(Number.isFinite(reset) ? { allowanceResetsAt: reset } : {}),
      fetchedAt: Date.now(),
    };
  },
  // CCode exposes the key's plan, credits and rate limits at GET /v1/key,
  // the 5-hour/weekly/monthly windows at GET /v1/limits, and aggregate token
  // usage at GET /v1/usage. The key row is authoritative; auxiliary failures
  // must not manufacture a zero wallet or hide the credential state.
  ccode: async (key) => {
    const headers = {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      'User-Agent': 'Koryphaios/1.0',
    };
    const [keyPayload, limitsPayload, usagePayload] = await Promise.all([
      getJson('https://api.ccode.si/v1/key', headers),
      getJson('https://api.ccode.si/v1/limits', headers).catch(() => undefined),
      getJson('https://api.ccode.si/v1/usage', headers).catch(() => undefined),
    ]);
    return ccodeBalanceFrom(keyPayload, limitsPayload, usagePayload);
  },
  // Coarena exposes both the wallet and today's allowance to a normal key:
  // GET /api/v1/credits → { plan, balance_usd, held_usd, available_usd, ... }
  // GET /api/v1/limits  → { data: { usd_per_day, today: { used_usd, ... } } }
  coarena: async (key) => {
    const headers = {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      'User-Agent': 'Koryphaios/1.0',
    };
    const credits = await getJson('https://coarena.ai/api/v1/credits', headers);
    // The wallet is the authoritative part; a limits failure must not hide a
    // real balance, and neither failure may manufacture a zero.
    const limits = await getJson('https://coarena.ai/api/v1/limits', headers).catch(
      () => undefined,
    );
    return coarenaBalanceFrom(credits, limits);
  },
  // GET /v1/balance → { account_name, credit_balance }. The account name is
  // the owner's email address and is deliberately not read.
  infron: async (key) => {
    const j = (await getJson('https://llm.onerouter.pro/v1/balance', {
      Authorization: `Bearer ${key}`,
      'User-Agent': 'Koryphaios/1.0',
    })) as { credit_balance?: unknown };
    const credit = typeof j.credit_balance === 'number' ? j.credit_balance : NaN;
    return {
      provider: 'infron',
      availableUsd: Number.isFinite(credit) ? Math.max(0, credit) : null,
      fetchedAt: Date.now(),
    };
  },
  // CrowLLM exposes the standard One API billing routes. They answered 401
  // unauthenticated; only explicitly reported fields are used, and a failed
  // route never invents a zero wallet.
  crowllm: async (key) => {
    const headers = {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      'User-Agent': 'Koryphaios/1.0',
    };
    const end = new Date();
    const start = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1));
    const date = (value: Date) => value.toISOString().slice(0, 10);
    const [subscription, usage] = await Promise.all([
      getJson('https://crowllm.com/v1/dashboard/billing/subscription', headers).catch(
        () => undefined,
      ),
      getJson(
        `https://crowllm.com/v1/dashboard/billing/usage?start_date=${date(start)}&end_date=${date(end)}`,
        headers,
      ).catch(() => undefined),
    ]);
    if (subscription === undefined && usage === undefined) {
      throw new Error('billing unavailable');
    }
    return crowllmBalanceFrom(subscription, usage);
  },
  // GET /v2/customers/my/balance → { account_balance: "12.23", month_to_date_usage }
  digitalocean: async (key) => {
    const j = (await getJson('https://api.digitalocean.com/v2/customers/my/balance', {
      Authorization: `Bearer ${key}`,
    })) as { account_balance?: string; month_to_date_usage?: string };
    const v = j.account_balance != null ? Number(j.account_balance) : NaN;
    const used = j.month_to_date_usage != null ? Number(j.month_to_date_usage) : NaN;
    return {
      provider: 'digitalocean',
      availableUsd: Number.isFinite(v) ? Math.max(0, v) : null,
      ...(Number.isFinite(used) ? { usedUsd: used } : {}),
      fetchedAt: Date.now(),
    };
  },
};

export const BALANCE_CAPABLE_PROVIDERS = Object.keys(FETCHERS);

/** Fetch live balances for the providers we have keys for. Failures are per-
 *  provider (a dead endpoint never breaks the billing view). */
export async function getProviderBalances(
  keys: Record<string, string | undefined>,
  opts?: { forceRefresh?: boolean; allowInference?: boolean },
): Promise<ProviderBalance[]> {
  const jobs = Object.entries(FETCHERS)
    .filter(([name]) => keys[name])
    .map(async ([name, fetcher]) => {
      const now = Date.now();
      // A provider may have multiple logins. Never reuse a snapshot, failure
      // or in-flight request from another credential after switching accounts.
      const cacheKey = name + ':' + createHash('sha256').update(keys[name]!).digest('hex');
      const hit = cache.get(cacheKey);
      // Token Harbor's allowance is an inference probe, even on a free model.
      if (name === 'tokenharbor' && opts?.allowInference === false)
        return isProviderBalanceCacheFresh(hit, now) ? hit!.value : null;
      if (!opts?.forceRefresh && isProviderBalanceCacheFresh(hit, now)) return hit!.value;

      const failure = failures.get(cacheKey);
      if (!opts?.forceRefresh && failure && now - failure.at < FAILURE_BACKOFF_MS) {
        return hit?.value ?? null;
      }

      let request = inFlight.get(cacheKey);
      if (!request) {
        request = fetcher(keys[name]!)
          .then((value) => {
            cache.set(cacheKey, { at: Date.now(), value });
            failures.delete(cacheKey);
            return value;
          })
          .catch((err: unknown) => {
            failures.set(cacheKey, {
              at: Date.now(),
              error: err instanceof Error ? err.message : String(err),
            });
            return cache.get(cacheKey)?.value ?? null;
          })
          .finally(() => {
            inFlight.delete(cacheKey);
          });
        inFlight.set(cacheKey, request);
      }
      return request;
    });
  return (await Promise.all(jobs)).filter((b): b is ProviderBalance => b != null);
}
