// CLI usage readers — real local data written by the agent CLIs themselves.
//
// Subscription CLIs are flat-rate, so instead of dollars-spent we report:
//   • token usage over hourly / daily / weekly / monthly windows
//   • the provider's OWN quota state (% burned + reset time) where the CLI
//     records it locally (Codex writes rate_limits into every session log)
//   • the raw inference API model equivalent for each CLI model (apiModelId)
//     so users can see what subscription models map to on the backing API
//
// Sources verified on-disk:
//   claude       ~/.claude/projects/**/*.jsonl              message.usage + message.model
//   codex        ~/.codex/sessions/**/*.jsonl               token_count events + rate_limits
//   copilot      ~/.copilot/session-state/<uuid>/events.jsonl  modelMetrics usage totals
//   grok         ~/.grok/sessions/<cwd>/<session>/signals.json  contextTokensUsed + modelsUsed
//   antigravity  credit-accountant DB + live /usage command  (protobuf transcripts not parseable)
//   cursor       credit-accountant DB                         (agent-transcripts have no token counts)
//   devin        ~/.local/share/devin/cli/transcripts/*.json  ATIF final_metrics (session totals)
//   kimicode     ~/.kimi/sessions/<hash>/<uuid>/wire.jsonl    StatusUpdate token_usage events
//   freebuff     Kory PTY usage events sourced from Freebuff's own log.jsonl
//
// Quota state: claude, codex, copilot, antigravity, and devin expose live
// quota — devin through the CLI's own GetUserStatus account RPC
// (devin-account.ts: plan tier, daily/weekly remaining %, reset times).
// cursor and kimicode return empty quotas because their CLIs don't expose a
// local quota state — usage limits are enforced server-side by the backing
// API and are not written to disk in a parseable form.

import { readdirSync, statSync, readFileSync, existsSync, realpathSync } from 'node:fs';
import { readdir, stat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import type { ProviderName } from '@koryphaios/shared';
import { discoverCliAccounts, type DiscoveredCliAccount } from '../providers/cli-accounts';
import { CodexAppServer } from '../providers/codex-app-server';
import { getUsageSamplesByProvider } from '../credit-accountant';
import { getContext } from '../context';
import {
  getFreebuffAccountSnapshot,
  type FreebuffAccountSnapshot,
} from '../providers/freebuff-account';
import {
  getFreebuffModelDisplayName,
  resolveFreebuffOpenRouterPricing,
} from '../providers/freebuff-model-catalog';
import { serverLog } from '../logger';
import { detectFreebuffCLILogin, discoverFreebuffAccounts } from '../providers/auth-utils';
import { fetchAntigravityQuotaGroups } from '../providers/antigravity-quota';
import { getDevinAccountSnapshot } from '../providers/devin-account';
import {
  getOpenRouterPricingCatalog,
  quoteOpenRouterInput,
  quoteOpenRouterUsage,
  resolveOpenRouterModelPricing,
  type OpenRouterModelPricing,
  type OpenRouterPricingCatalog,
} from '../providers/openrouter-pricing';

export interface UsageWindowModel {
  model: string;
  displayName?: string;
  tokensIn: number;
  tokensOut: number;
  apiEquivalent?: string;
  apiProvider?: string;
  apiValueUsd?: number;
}

export interface UsageWindow {
  /** 'hour' | 'day' | 'week' | 'month' */
  period: string;
  tokensIn: number;
  tokensOut: number;
  cacheRead: number;
  /** Number of calendar days with token activity inside this window. */
  activeDays?: number;
  /** At least one actual record exists in the window, including explicit zero. */
  hasObservedUsage?: boolean;
  /** Equivalent raw-API value for this window only. Never an actual subscription charge. */
  apiValueUsd?: number;
  /** Per-model usage scoped strictly to this window. */
  byModel?: UsageWindowModel[];
}

export interface QuotaWindow {
  label: string;
  usedPercent: number;
  resetsAt: number | null; // epoch ms
  windowMinutes: number | null;
}

export interface CliUsageReport {
  provider: string;
  accountId?: string;
  accountLabel?: string;
  accountEmail?: string;
  available: boolean;
  /** Whether the local session files can be attributed to this exact profile. */
  attribution: 'account' | 'unavailable';
  attributionNote?: string;
  planType?: string;
  /** Current account-wide credit balance when the official Codex CLI reports one. */
  creditBalance?: string | null;
  /** Provider-reported Freebucks; intentionally excluded from USD balances. */
  freebuffAccount?: FreebuffAccountSnapshot;
  /** Provenance for the activity time series. */
  usageSource?: 'local-session-history' | 'codex-app-server' | 'kory-provider-events';
  /** Whether both sides came from upstream usage or only input context was exposed. */
  usagePrecision?: 'provider-reported' | 'input-context-only';
  /** Equivalent raw-API value for the covered token sides. Never an actual subscription charge. */
  apiValueUsd?: number;
  apiValueCoverage?: 'full' | 'input-only';
  /** Official input-price scenarios when actual cache-token evidence is unavailable. */
  apiValueMinUsd?: number;
  apiValueMaxUsd?: number;
  apiFreshInputValueUsd?: number;
  apiFreshValueUsd?: number;
  apiCacheAdjustedValueUsd?: number;
  pricingSource?: 'openrouter-live';
  pricingUpdatedAt?: number;
  cacheAccounting?: 'provider-reported' | 'unavailable';
  /** Provenance for provider-enforced quota limits, distinct from token activity. */
  quotaSource?: 'live-cli-account';
  windows: UsageWindow[];
  /** Calendar-day token totals from the same local CLI session records. */
  dailyUsage: Array<{ date: string; tokens: number; observed?: boolean }>;
  /** Calendar coverage is not evidence that all account usage was recorded. */
  historyCoverage?: {
    source: 'local-records' | 'provider-buckets';
    from: string;
    through: string;
    observedDays: number;
    supports90Days: boolean;
  };
  quotas: QuotaWindow[];
  byModel: Array<{
    model: string;
    displayName?: string;
    tokensIn: number;
    tokensOut: number;
    /** The raw inference API model ID this CLI model maps to (e.g. claude-sonnet-4-5-20250929). */
    apiEquivalent?: string;
    /** The API provider that serves the equivalent model (e.g. anthropic, openai, google). */
    apiProvider?: string;
    /** Equivalent raw-API value for the covered token sides. */
    apiValueUsd?: number;
    apiValueCoverage?: 'full' | 'input-only';
    apiValueMinUsd?: number;
    apiValueMaxUsd?: number;
    apiFreshInputValueUsd?: number;
    apiFreshValueUsd?: number;
    apiCacheAdjustedValueUsd?: number;
    promptUsdPerMillion?: number;
    completionUsdPerMillion?: number;
    cacheReadUsdPerMillion?: number;
    cacheWriteUsdPerMillion?: number;
    pricingHasThresholds?: boolean;
    /** Provider-owned full context window for this model. */
    contextWindow?: number;
  }>;
  /** API comparison source. Pricing metadata does not identify a turn's serving provider. */
  apiProviderName?: string;
  /** Current installed CLI picker metadata, even before the first turn. */
  modelCatalog?: Array<{
    model: string;
    name: string;
    contextWindow?: number;
    contextVerified: boolean;
    apiEquivalent?: string;
    promptUsdPerMillion?: number;
    completionUsdPerMillion?: number;
    cacheReadUsdPerMillion?: number;
    cacheWriteUsdPerMillion?: number;
    pricingHasThresholds?: boolean;
  }>;
  updatedAt: number;
}

const WINDOWS_MS: Array<[string, number]> = [
  ['hour', 60 * 60 * 1000],
  ['day', 24 * 60 * 60 * 1000],
  ['week', 7 * 24 * 60 * 60 * 1000],
  ['month', 30 * 24 * 60 * 60 * 1000],
];
const SCAN_HORIZON_MS = 31 * 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
// No single CLI reader may block Billing forever. Spawned CLIs (agy /usage,
// Codex app-server) and large session trees can stall; a hung reader resolves
// to null so the remaining subscriptions still index. The Codex app-server
// allows 30s per RPC, so keep this above that to avoid cutting off a slow but
// healthy Codex probe.
const READER_TIMEOUT_MS = 45_000;
const MODEL_REFRESH_TIMEOUT_MS = 8_000;

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
    timer.unref?.();
  });
  return Promise.race([work, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export interface UsageSample {
  ts: number;
  /** Null when the CLI reports only a total without a unique model identity. */
  model: string | null;
  tokensIn: number;
  tokensOut: number;
  cacheRead: number;
  /** Whether cacheRead is already part of tokensIn for this log format. */
  cacheReadIncludedInTokensIn?: boolean;
  /** Whether this log format explicitly reports the cache-read field. */
  cacheReadEvidence?: boolean;
}

const pricingSamplesByReport = new WeakMap<CliUsageReport, UsageSample[]>();

function withPricingSamples(report: CliUsageReport, samples: UsageSample[]): CliUsageReport {
  pricingSamplesByReport.set(report, samples);
  return report;
}

function isReportedModel(model: string | null): model is string {
  if (model === null) return false;
  const value = model.trim();
  return (
    value.length > 0 &&
    !value.startsWith('<') &&
    !/(?:^|[-_])(unknown|synthetic|null|undefined)$/i.test(value)
  );
}

function hasReportedUsage(samples: UsageSample[]): boolean {
  return samples.some(
    (sample) =>
      (sample.model === null || isReportedModel(sample.model)) &&
      (sample.tokensIn > 0 || sample.tokensOut > 0),
  );
}

let cached: { at: number; reports: CliUsageReport[] } | null = null;
let inFlight: Promise<CliUsageReport[]> | null = null;
const CACHE_TTL_MS = 60_000;

async function* walkJsonlAsync(root: string, newerThan: number): AsyncGenerator<string> {
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: import('node:fs').Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err: unknown) {
      // Expected: directory may vanish between existsSync and readdir, or be
      // unreadable. Skipping it is safe — we just lose those session files.
      serverLog.debug(
        { dir, err: err instanceof Error ? err.message : String(err) },
        'walkJsonlAsync: readdir skipped',
      );
      continue;
    }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.name.endsWith('.jsonl')) {
        try {
          if ((await stat(full)).mtimeMs >= newerThan) yield full;
        } catch (err: unknown) {
          // Expected: file was removed or renamed between readdir and stat.
          serverLog.debug(
            { full, err: err instanceof Error ? err.message : String(err) },
            'walkJsonlAsync: stat skipped (raced)',
          );
        }
      }
    }
  }
}

function* walkJsonl(root: string, newerThan: number): Generator<string> {
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err: unknown) {
      serverLog.debug(
        { dir, err: err instanceof Error ? err.message : String(err) },
        'walkJsonl: readdir skipped',
      );
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name.endsWith('.jsonl')) {
        try {
          if (statSync(full).mtimeMs >= newerThan) yield full;
        } catch (err: unknown) {
          serverLog.debug(
            { full, err: err instanceof Error ? err.message : String(err) },
            'walkJsonl: stat skipped (raced)',
          );
        }
      }
    }
  }
}

export function windowsFromSamples(samples: UsageSample[], now: number): UsageWindow[] {
  return WINDOWS_MS.map(([period, ms]) => {
    let tokensIn = 0,
      tokensOut = 0,
      cacheRead = 0;
    const activeDaySet = new Set<string>();
    let hasObservedUsage = false;
    const perModel = new Map<string, { in: number; out: number }>();
    for (const s of samples) {
      if (
        !Number.isFinite(s.ts) ||
        s.ts > now ||
        now - s.ts > ms ||
        (s.model !== null && !isReportedModel(s.model))
      )
        continue;
      hasObservedUsage = true;
      tokensIn += s.tokensIn;
      tokensOut += s.tokensOut;
      cacheRead += s.cacheRead;
      if (s.tokensIn + s.tokensOut > 0) {
        activeDaySet.add(new Date(s.ts).toISOString().slice(0, 10));
        if (s.model === null) continue;
        const m = perModel.get(s.model) ?? { in: 0, out: 0 };
        m.in += s.tokensIn;
        m.out += s.tokensOut;
        perModel.set(s.model, m);
      }
    }
    const byModel: UsageWindowModel[] = [...perModel.entries()]
      .map(([model, t]) => ({ model, tokensIn: t.in, tokensOut: t.out }))
      .sort((a, b) => b.tokensIn + b.tokensOut - (a.tokensIn + a.tokensOut));
    return {
      period,
      tokensIn,
      tokensOut,
      cacheRead,
      activeDays: activeDaySet.size,
      hasObservedUsage,
      byModel,
    };
  });
}

export function dailyUsageFromSamples(
  samples: UsageSample[],
  now: number,
  days = 30,
): CliUsageReport['dailyUsage'] {
  const end = new Date(now);
  const endDay = Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate());
  const startDay = endDay - (days - 1) * DAY_MS;
  const totals = new Map<string, number>();
  for (const sample of samples) {
    if (
      (sample.model !== null && !isReportedModel(sample.model)) ||
      !Number.isFinite(sample.ts) ||
      !Number.isFinite(sample.tokensIn) ||
      !Number.isFinite(sample.tokensOut) ||
      sample.tokensIn < 0 ||
      sample.tokensOut < 0 ||
      sample.ts < startDay ||
      sample.ts > now
    )
      continue;
    const date = new Date(sample.ts).toISOString().slice(0, 10);
    totals.set(date, (totals.get(date) ?? 0) + sample.tokensIn + sample.tokensOut);
  }
  return Array.from({ length: days }, (_, index) => {
    const date = new Date(startDay + index * DAY_MS).toISOString().slice(0, 10);
    return { date, tokens: totals.get(date) ?? 0, observed: totals.has(date) };
  });
}

/** Strict UTC calendar-day key; no overflow normalization such as February 31. */
function validCliDay(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const ms = Date.parse(date + 'T00:00:00Z');
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date;
}
function dayOffset(date: string, days: number): string {
  return new Date(Date.parse(date + 'T00:00:00Z') + days * DAY_MS).toISOString().slice(0, 10);
}
export function normalizeProviderDailyUsage(
  buckets: CliUsageReport['dailyUsage'],
  now: number,
): CliUsageReport['dailyUsage'] {
  const today = new Date(now).toISOString().slice(0, 10);
  const byDate = new Map<string, CliUsageReport['dailyUsage'][number]>();
  const ambiguous = new Set<string>();
  for (const bucket of buckets) {
    if (
      !validCliDay(bucket.date) ||
      bucket.date > today ||
      !Number.isFinite(bucket.tokens) ||
      bucket.tokens < 0
    )
      continue;
    if (byDate.has(bucket.date)) ambiguous.add(bucket.date);
    else byDate.set(bucket.date, { date: bucket.date, tokens: bucket.tokens, observed: true });
  }
  return [...byDate.values()]
    .filter((bucket) => !ambiguous.has(bucket.date))
    .sort((a, b) => a.date.localeCompare(b.date));
}
export function attachCliHistoryCoverage(report: CliUsageReport): CliUsageReport {
  if (report.attribution === 'unavailable') {
    return { ...report, dailyUsage: [], historyCoverage: undefined };
  }
  if (report.usageSource === 'codex-app-server') {
    const dailyUsage = normalizeProviderDailyUsage(report.dailyUsage, report.updatedAt);
    if (!dailyUsage.length) return { ...report, dailyUsage, historyCoverage: undefined };
    const from = dailyUsage[0].date,
      through = dailyUsage[dailyUsage.length - 1].date;
    const dates = new Set(dailyUsage.map((d) => d.date));
    const supports90Days = Array.from({ length: 90 }, (_, i) => dayOffset(through, -i)).every(
      (date) => dates.has(date),
    );
    return {
      ...report,
      dailyUsage,
      historyCoverage: {
        source: 'provider-buckets',
        from,
        through,
        observedDays: dailyUsage.length,
        supports90Days,
      },
    };
  }
  const through = new Date(report.updatedAt).toISOString().slice(0, 10);
  const from = dayOffset(through, -29);
  const dailyUsage = report.dailyUsage.filter(
    (d) => validCliDay(d.date) && d.date >= from && d.date <= through,
  );
  const observedDays = dailyUsage.filter((d) => d.observed === true).length;
  if (!observedDays)
    return { ...report, dailyUsage: [], usageSource: undefined, historyCoverage: undefined };
  return {
    ...report,
    dailyUsage,
    usageSource: report.usageSource ?? 'local-session-history',
    historyCoverage: {
      source: 'local-records',
      from,
      through,
      observedDays,
      supports90Days: false,
    },
  };
}

/**
 * Windows derived from day-granular live buckets. Each window is a whole-day
 * range ending today so its boundary matches the bucket keys: `day` is today
 * only, `week` is today plus the 6 preceding days, `month` is today plus the
 * 29 preceding days. `hour` has no sub-day bucket to read, so it reports
 * today's bucket (the finest granularity the live snapshot has). A rolling
 * `now - ms` cutoff landed on yesterday's date for the day window, summing
 * yesterday and today together.
 */
export function windowsFromDailyUsage(
  dailyUsage: Array<{ date: string; tokens: number }>,
  now: number,
): UsageWindow[] {
  const nowDate = new Date(now);
  const todayStart = Date.UTC(
    nowDate.getUTCFullYear(),
    nowDate.getUTCMonth(),
    nowDate.getUTCDate(),
  );
  const today = new Date(todayStart).toISOString().slice(0, 10);
  const windowDays: Record<string, number> = { hour: 1, day: 1, week: 7, month: 30 };
  return WINDOWS_MS.map(([period]) => {
    const days = windowDays[period] ?? 1;
    const cutoff = new Date(todayStart - (days - 1) * DAY_MS).toISOString().slice(0, 10);
    const inRange = dailyUsage.filter((entry) => entry.date >= cutoff && entry.date <= today);
    const tokens = inRange.reduce((sum, entry) => sum + entry.tokens, 0);
    const activeDays = inRange.filter((entry) => entry.tokens > 0).length;
    return {
      period,
      tokensIn: tokens,
      tokensOut: 0,
      cacheRead: 0,
      activeDays,
      hasObservedUsage: inRange.length > 0,
    };
  });
}

/** Resolves a CLI-local model name to its raw inference API equivalent.
 *  Returns `{ apiEquivalent, apiProvider }` when the provider's model catalog
 *  contains a matching entry (by id, apiModelId, or realModelId); otherwise
 *  the fields are omitted so the UI can show "—" rather than a fabricated id. */
export type ApiEquivalentResolver = (
  model: string,
) => { apiEquivalent?: string; apiProvider?: string } | null;

export function byModelFromSamples(
  samples: UsageSample[],
  now: number,
  resolveApi?: ApiEquivalentResolver,
): CliUsageReport['byModel'] {
  const perModel = new Map<string, { in: number; out: number }>();
  for (const s of samples) {
    if (
      !Number.isFinite(s.ts) ||
      s.ts > now ||
      now - s.ts > 30 * 24 * 60 * 60 * 1000 ||
      !isReportedModel(s.model)
    )
      continue;
    const m = perModel.get(s.model) ?? { in: 0, out: 0 };
    m.in += s.tokensIn;
    m.out += s.tokensOut;
    perModel.set(s.model, m);
  }
  return [...perModel.entries()]
    .map(([model, t]) => {
      const entry: {
        model: string;
        tokensIn: number;
        tokensOut: number;
        apiEquivalent?: string;
        apiProvider?: string;
      } = { model, tokensIn: t.in, tokensOut: t.out };
      const resolved = resolveApi?.(model);
      if (resolved?.apiEquivalent) entry.apiEquivalent = resolved.apiEquivalent;
      if (resolved?.apiProvider) entry.apiProvider = resolved.apiProvider;
      return entry;
    })
    .sort((a, b) => b.tokensIn + b.tokensOut - (a.tokensIn + a.tokensOut));
}

// ── API equivalent resolution ────────────────────────────────────────────────
// Each CLI subscription routes to a backing raw inference API. We resolve the
// apiModelId from the live provider model catalog so the billing view can show
// the exact API model a subscription turn maps to (e.g. claude-sonnet-4-5 →
// claude-sonnet-4-5-20250929 on the anthropic API).

/** Maps a CLI provider name to its backing raw inference API provider. */
export const CLI_API_PROVIDER_MAP: Record<string, string> = {
  claude: 'anthropic',
  codex: 'openai',
  'codex-auth': 'openai',
  copilot: 'openai',
  grok: 'xai',
  antigravity: 'google',
  cursor: 'openai',
  devin: 'devin',
  kimicode: 'kimicode',
  kilocode: 'kilocode',
  freebuff: 'openrouter',
};

/** Builds a resolver that consults the provider's live model catalog to map
 *  CLI-local model names to their raw API model IDs. Falls back to the
 *  CLI_API_PROVIDER_MAP for the apiProvider field when the catalog has no
 *  explicit mapping (e.g. the model is already an API id). */
export function makeApiEquivalentResolver(providerName: string): ApiEquivalentResolver {
  const fallbackApiProvider = CLI_API_PROVIDER_MAP[providerName];
  let models:
    | Array<{ id: string; apiModelId?: string; realModelId?: string; provider?: string }>
    | null
    | undefined;
  const loadModels = (): typeof models => {
    if (models !== undefined) return models;
    try {
      const provider = getContext().providers.get(providerName as ProviderName);
      models = provider ? provider.listModels() : null;
    } catch (err: unknown) {
      serverLog.debug(
        { err: err instanceof Error ? err.message : String(err), provider: providerName },
        'makeApiEquivalentResolver: provider lookup failed',
      );
      models = null;
    }
    return models;
  };
  return (model: string) => {
    const catalog = loadModels();
    if (!catalog || catalog.length === 0) {
      return fallbackApiProvider ? { apiProvider: fallbackApiProvider } : null;
    }
    const match = catalog.find(
      (m) => m.id === model || m.apiModelId === model || m.realModelId === model,
    );
    if (!match) {
      return fallbackApiProvider ? { apiProvider: fallbackApiProvider } : null;
    }
    return {
      apiEquivalent: match.apiModelId ?? match.realModelId ?? match.id,
      apiProvider:
        (match.apiModelId ?? match.realModelId)?.split('/')[0] ??
        match.provider ??
        fallbackApiProvider,
    };
  };
}

async function applyOpenRouterEquivalentPricing(
  report: CliUsageReport,
  samples: UsageSample[],
  now: number,
): Promise<void> {
  const catalog = await getOpenRouterPricingCatalog();
  report.apiProviderName = 'openrouter';
  if (!catalog) return;
  applyOpenRouterEquivalentPricingFromCatalog(report, samples, now, catalog);
}

export function applyOpenRouterEquivalentPricingFromCatalog(
  report: CliUsageReport,
  samples: UsageSample[],
  now: number,
  catalog: OpenRouterPricingCatalog,
): void {
  report.apiProviderName = 'openrouter';
  const cutoff = now - 30 * DAY_MS;
  const outputKnown = report.usagePrecision !== 'input-context-only';
  const resolvedByModel = new Map<
    string,
    { official: OpenRouterModelPricing; displayName?: string }
  >();
  report.byModel = report.byModel.map((entry) => {
    const providerHint = entry.apiProvider;
    const candidates = [...new Set([entry.apiEquivalent, entry.model].filter(Boolean))] as string[];
    const official = candidates
      .map((candidate) => resolveOpenRouterModelPricing(catalog, candidate, providerHint))
      .find((candidate) => candidate !== null);
    if (!official) {
      return { ...entry, apiEquivalent: undefined, apiProvider: 'openrouter' };
    }
    resolvedByModel.set(entry.model, { official, displayName: entry.displayName });

    const requests = samples
      .filter(
        (sample) =>
          sample.model === entry.model &&
          sample.ts >= cutoff &&
          sample.ts <= now &&
          sample.tokensIn >= 0,
      )
      .map((sample) => ({
        tokensIn:
          sample.tokensIn + (sample.cacheReadIncludedInTokensIn === false ? sample.cacheRead : 0),
        tokensOut: sample.tokensOut,
        ...(sample.cacheReadEvidence ? { cacheReadTokens: sample.cacheRead } : {}),
      }));
    const quote = quoteOpenRouterUsage(official, requests);
    const coversOutput = outputKnown && quote.coversOutput;
    const freshValueUsd = coversOutput ? quote.freshValueUsd : quote.freshInputUsd;
    const cacheAdjustedValueUsd =
      quote.cacheReadAdjustedValueUsd !== undefined
        ? coversOutput
          ? quote.cacheReadAdjustedValueUsd
          : quote.cacheReadAdjustedValueUsd - (quote.outputUsd ?? 0)
        : undefined;
    return {
      ...entry,
      apiEquivalent: official.id,
      apiProvider: 'openrouter',
      apiValueUsd: cacheAdjustedValueUsd ?? freshValueUsd,
      apiValueCoverage: coversOutput ? ('full' as const) : ('input-only' as const),
      apiValueMinUsd: coversOutput ? quote.minimumValueUsd : quote.minimumInputUsd,
      apiValueMaxUsd: coversOutput ? quote.maximumValueUsd : quote.maximumInputUsd,
      apiFreshInputValueUsd: quote.freshInputUsd,
      apiFreshValueUsd: freshValueUsd,
      ...(cacheAdjustedValueUsd !== undefined
        ? { apiCacheAdjustedValueUsd: cacheAdjustedValueUsd }
        : {}),
      promptUsdPerMillion: quote.promptUsdPerMillion,
      ...(quote.completionUsdPerMillion !== undefined
        ? { completionUsdPerMillion: quote.completionUsdPerMillion }
        : {}),
      ...(quote.cacheReadUsdPerMillion !== undefined
        ? { cacheReadUsdPerMillion: quote.cacheReadUsdPerMillion }
        : {}),
      ...(quote.cacheWriteUsdPerMillion !== undefined
        ? { cacheWriteUsdPerMillion: quote.cacheWriteUsdPerMillion }
        : {}),
      pricingHasThresholds: quote.hasThresholdOverrides,
    };
  });

  const priced = report.byModel.filter((entry) => entry.apiValueUsd !== undefined);
  report.pricingSource = 'openrouter-live';
  report.pricingUpdatedAt = catalog.fetchedAt;
  report.cacheAccounting =
    samples.length > 0 && samples.every((sample) => sample.cacheReadEvidence)
      ? 'provider-reported'
      : 'unavailable';

  const windowDurationByPeriod = new Map<string, number>(WINDOWS_MS);
  report.windows = report.windows.map((win) => {
    const ms = windowDurationByPeriod.get(win.period);
    if (!ms) return win;
    const winCutoff = now - ms;
    const baseModels: UsageWindowModel[] =
      win.byModel ??
      (() => {
        const perModel = new Map<string, { in: number; out: number }>();
        for (const s of samples) {
          if (
            s.ts > now ||
            now - s.ts > ms ||
            !isReportedModel(s.model) ||
            s.tokensIn + s.tokensOut <= 0
          )
            continue;
          const m = perModel.get(s.model) ?? { in: 0, out: 0 };
          m.in += s.tokensIn;
          m.out += s.tokensOut;
          perModel.set(s.model, m);
        }
        return [...perModel.entries()]
          .map(([model, t]) => ({ model, tokensIn: t.in, tokensOut: t.out }))
          .sort((a, b) => b.tokensIn + b.tokensOut - (a.tokensIn + a.tokensOut));
      })();

    const pricedWinModels: UsageWindowModel[] = baseModels.map((m) => {
      const resolved = resolvedByModel.get(m.model);
      if (!resolved) return m;
      const winRequests = samples
        .filter(
          (sample) =>
            sample.model === m.model &&
            sample.ts >= winCutoff &&
            sample.ts <= now &&
            sample.tokensIn >= 0,
        )
        .map((sample) => ({
          tokensIn:
            sample.tokensIn + (sample.cacheReadIncludedInTokensIn === false ? sample.cacheRead : 0),
          tokensOut: sample.tokensOut,
          ...(sample.cacheReadEvidence ? { cacheReadTokens: sample.cacheRead } : {}),
        }));
      const winQuote = quoteOpenRouterUsage(resolved.official, winRequests);
      const winCoversOutput = outputKnown && winQuote.coversOutput;
      const winFresh = winCoversOutput ? winQuote.freshValueUsd : winQuote.freshInputUsd;
      const winCacheAdj =
        winQuote.cacheReadAdjustedValueUsd !== undefined
          ? winCoversOutput
            ? winQuote.cacheReadAdjustedValueUsd
            : winQuote.cacheReadAdjustedValueUsd - (winQuote.outputUsd ?? 0)
          : undefined;
      return {
        ...m,
        ...(resolved.displayName ? { displayName: resolved.displayName } : {}),
        apiEquivalent: resolved.official.id,
        apiProvider: 'openrouter',
        apiValueUsd: winCacheAdj ?? winFresh,
      };
    });

    const pricedModelsInWin = pricedWinModels.filter((m) => m.apiValueUsd !== undefined);
    const winApiValueUsd =
      win.tokensIn + win.tokensOut <= 0
        ? priced.length > 0
          ? 0
          : undefined
        : pricedModelsInWin.length > 0
          ? pricedModelsInWin.reduce((sum, m) => sum + m.apiValueUsd!, 0)
          : undefined;

    return {
      ...win,
      ...(winApiValueUsd !== undefined ? { apiValueUsd: winApiValueUsd } : {}),
      byModel: pricedWinModels,
    };
  });

  if (priced.length === 0) return;
  report.apiValueUsd = priced.reduce((sum, entry) => sum + entry.apiValueUsd!, 0);
  report.apiValueMinUsd = priced.reduce((sum, entry) => sum + entry.apiValueMinUsd!, 0);
  report.apiValueMaxUsd = priced.reduce((sum, entry) => sum + entry.apiValueMaxUsd!, 0);
  report.apiFreshInputValueUsd = priced.reduce(
    (sum, entry) => sum + entry.apiFreshInputValueUsd!,
    0,
  );
  report.apiFreshValueUsd = priced.reduce((sum, entry) => sum + entry.apiFreshValueUsd!, 0);
  if (priced.every((entry) => entry.apiCacheAdjustedValueUsd !== undefined)) {
    report.apiCacheAdjustedValueUsd = priced.reduce(
      (sum, entry) => sum + entry.apiCacheAdjustedValueUsd!,
      0,
    );
  }
  report.apiValueCoverage = priced.every((entry) => entry.apiValueCoverage === 'full')
    ? 'full'
    : 'input-only';
}

// ── Per-file sample cache ─────────────────────────────────────────────────────
// The claude tree alone is hundreds of MB of JSONL; parse each file once per
// (mtime,size) and reuse across refreshes.
const fileCache = new Map<string, { mtimeMs: number; size: number; samples: UsageSample[] }>();

type LineParser = (line: string, now: number) => UsageSample | null;

async function samplesFromFile(
  file: string,
  parse: LineParser,
  now: number,
): Promise<UsageSample[]> {
  let st: import('node:fs').Stats;
  try {
    st = await stat(file);
  } catch (err: unknown) {
    // Expected: file removed between walk and read. No samples to extract.
    serverLog.debug(
      { file, err: err instanceof Error ? err.message : String(err) },
      'samplesFromFile: stat failed, skipping',
    );
    return [];
  }
  const hit = fileCache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.samples;
  const out: UsageSample[] = [];
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err: unknown) {
    // Expected: file removed or became unreadable between stat and read.
    serverLog.debug(
      { file, err: err instanceof Error ? err.message : String(err) },
      'samplesFromFile: readFile failed, skipping',
    );
    return [];
  }
  for (const line of text.split('\n')) {
    const s = parse(line, now);
    if (s) out.push(s);
  }
  fileCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, samples: out });
  return out;
}

function parseClaudeLine(line: string, now: number): UsageSample | null {
  if (!line.includes('"usage"')) return null;
  try {
    const row = JSON.parse(line) as {
      timestamp?: string;
      message?: {
        id?: string;
        model?: string;
        usage?: {
          input_tokens?: number;
          output_tokens?: number;
          cache_read_input_tokens?: number;
          cache_creation_input_tokens?: number;
        };
      };
    };
    const u = row.message?.usage;
    if (!u) return null;
    const ts = row.timestamp ? Date.parse(row.timestamp) : NaN;
    if (!Number.isFinite(ts) || now - ts > SCAN_HORIZON_MS) return null;
    const model = row.message?.model?.trim();
    if (!model) return null;
    const sample: UsageSample & { id?: string } = {
      ts,
      model,
      tokensIn: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
      tokensOut: u.output_tokens ?? 0,
      cacheRead: u.cache_read_input_tokens ?? 0,
      cacheReadIncludedInTokensIn: false,
      cacheReadEvidence: true,
    };
    if (row.message?.id) sample.id = row.message.id;
    return sample;
  } catch (err: unknown) {
    // Expected: malformed JSONL line in a session log. Skipping one line
    // doesn't lose the rest of the file's samples.
    serverLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'parseClaudeLine: skipped malformed line',
    );
    return null;
  }
}

// ── Claude Code ───────────────────────────────────────────────────────────────

async function readClaude(now: number): Promise<CliUsageReport> {
  // Scan BOTH the user's ~/.claude AND Koryphaios's isolated claude-home so
  // the billing view reflects TOTAL subscription burn (theirs + ours).
  const roots = [
    join(homedir(), '.claude', 'projects'),
    join(homedir(), '.koryphaios', 'claude-home', 'projects'),
  ];
  const samples: UsageSample[] = [];
  // Streaming rewrites the same assistant message id with growing usage —
  // keep only the LAST occurrence per message id.
  const byId = new Map<string, UsageSample>();
  for (const root of roots) {
    if (!existsSync(root)) continue;
    for await (const file of walkJsonlAsync(root, now - SCAN_HORIZON_MS)) {
      for (const sample of await samplesFromFile(file, parseClaudeLine, now)) {
        const id = (sample as UsageSample & { id?: string }).id;
        if (id) byId.set(id, sample);
        else samples.push(sample);
      }
    }
  }
  samples.push(...byId.values());
  return withPricingSamples(
    {
      provider: 'claude',
      apiProviderName: CLI_API_PROVIDER_MAP['claude'],
      available: hasReportedUsage(samples),
      attribution: 'account',
      windows: windowsFromSamples(samples, now),
      dailyUsage: dailyUsageFromSamples(samples, now),
      quotas: [],
      byModel: byModelFromSamples(samples, now, makeApiEquivalentResolver('claude')),
      updatedAt: now,
    },
    samples,
  );
}

// ── Codex ─────────────────────────────────────────────────────────────────────

function codexSessionRoot(profileDir: string): string {
  const root = join(profileDir, 'sessions');
  try {
    return realpathSync(root);
  } catch (err: unknown) {
    // Expected: sessions dir doesn't exist yet. The unexpanded path is a
    // safe fallback — it just won't match any files until it does exist.
    serverLog.debug(
      { root, err: err instanceof Error ? err.message : String(err) },
      'codexSessionRoot: realpath failed, using literal path',
    );
    return root;
  }
}

export function codexSessionAttribution(
  accounts: Array<Pick<DiscoveredCliAccount, 'id' | 'label' | 'profileDir'>>,
  resolveRoot: (profileDir: string) => string = codexSessionRoot,
): Map<string, string | undefined> {
  const owners = new Map<string, Pick<DiscoveredCliAccount, 'id' | 'label' | 'profileDir'>>();
  const notes = new Map<string, string | undefined>();
  for (const account of accounts) {
    const root = resolveRoot(account.profileDir);
    const owner = owners.get(root);
    if (owner) {
      notes.set(account.id, `Shares local session history with ${owner.label}`);
    } else {
      owners.set(root, account);
      notes.set(account.id, undefined);
    }
  }
  return notes;
}

function normalizedPlan(plan?: string | null): string | null {
  const value = plan?.trim().toLowerCase();
  return value || null;
}

export function codexAttributionNote(
  sharedHistoryNote: string | undefined,
  profilePlan: string | null | undefined,
  sessionPlan: string | undefined,
): string | undefined {
  if (sharedHistoryNote) return sharedHistoryNote;
  const expected = normalizedPlan(profilePlan);
  const observed = normalizedPlan(sessionPlan);
  if (expected && observed && expected !== observed) {
    return `Session history reports a ${observed.toUpperCase()} plan, but this profile is ${expected.toUpperCase()}`;
  }
  return undefined;
}

/** Format a Codex quota window's human-readable label from its duration. */
export function codexQuotaLabel(
  windowMinutes: number | null | undefined,
  fallback = 'quota',
): string {
  if (windowMinutes === 300) return '5-hour';
  if (windowMinutes === 10080) return 'weekly';
  if (windowMinutes != null && windowMinutes > 0) return `${Math.round(windowMinutes / 60)}h`;
  return fallback;
}

/** Drop quota windows whose reset time has already passed so stale historical
 *  snapshots (for example from an older session log) never report pre-reset
 *  exhaustion as current usage. */
export function filterActiveQuotas(quotas: QuotaWindow[], now: number): QuotaWindow[] {
  return quotas.filter((q) => q.resetsAt == null || q.resetsAt > now);
}

async function readCodex(
  now: number,
  account?: DiscoveredCliAccount,
  attributionNote?: string,
): Promise<CliUsageReport> {
  const root = join(account?.profileDir ?? join(homedir(), '.codex'), 'sessions');
  const samples: UsageSample[] = [];
  let latestLimits: {
    ts: number;
    plan?: string;
    primary?: { used_percent?: number; window_minutes?: number; resets_at?: number };
    secondary?: { used_percent?: number; window_minutes?: number; resets_at?: number };
  } | null = null;

  if (!attributionNote && existsSync(root)) {
    for await (const file of walkJsonlAsync(root, now - SCAN_HORIZON_MS)) {
      let text: string;
      try {
        text = await readFile(file, 'utf8');
      } catch (err: unknown) {
        // Expected: file removed between walk and read.
        serverLog.debug(
          { file, err: err instanceof Error ? err.message : String(err) },
          'readCodex: readFile skipped',
        );
        continue;
      }
      // Session logs carry the selected model in turn_context records and
      // CUMULATIVE totals in token_count records. Associate each delta with
      // the latest real model from that same session; never invent a model id.
      let activeModel: string | null = null;
      // last_token_usage, which is exactly one turn's tokens.
      for (const line of text.split('\n')) {
        try {
          const row = JSON.parse(line) as {
            type?: string;
            timestamp?: string;
            payload?: {
              type?: string;
              model?: string;
              info?: {
                last_token_usage?: {
                  input_tokens?: number;
                  cached_input_tokens?: number;
                  output_tokens?: number;
                };
              };
              rate_limits?: {
                plan_type?: string;
                primary?: { used_percent?: number; window_minutes?: number; resets_at?: number };
                secondary?: { used_percent?: number; window_minutes?: number; resets_at?: number };
              };
            };
          };
          if (row.type === 'turn_context' && typeof row.payload?.model === 'string') {
            activeModel = row.payload.model.trim() || null;
            continue;
          }
          if (row.payload?.type !== 'token_count') continue;
          const ts = row.timestamp ? Date.parse(row.timestamp) : NaN;
          if (!Number.isFinite(ts)) continue;
          const last = row.payload.info?.last_token_usage;
          if (last && activeModel && now - ts <= SCAN_HORIZON_MS) {
            samples.push({
              ts,
              model: activeModel,
              tokensIn: last.input_tokens ?? 0,
              tokensOut: last.output_tokens ?? 0,
              cacheRead: last.cached_input_tokens ?? 0,
            });
          }
          const rl = row.payload.rate_limits;
          if (rl && (!latestLimits || ts > latestLimits.ts)) {
            latestLimits = { ts, plan: rl.plan_type, primary: rl.primary, secondary: rl.secondary };
          }
        } catch (err: unknown) {
          // Expected: malformed JSONL line. Skipping one line preserves the
          // rest of the session's token_count events.
          serverLog.debug(
            { file, err: err instanceof Error ? err.message : String(err) },
            'readCodex: skipped malformed line',
          );
        }
      }
    }
  }

  const quotas: QuotaWindow[] = [];
  const describe = (w?: { used_percent?: number; window_minutes?: number; resets_at?: number }) => {
    if (!w || typeof w.used_percent !== 'number') return;
    const mins = w.window_minutes ?? null;
    const resetsAt = w.resets_at != null ? w.resets_at * 1000 : null;
    if (resetsAt != null && resetsAt <= now) return;
    quotas.push({
      label: codexQuotaLabel(mins),
      usedPercent: Math.max(0, Math.min(100, w.used_percent)),
      resetsAt,
      windowMinutes: mins,
    });
  };
  describe(latestLimits?.primary);
  describe(latestLimits?.secondary);

  // The official app-server has read-only account/usage/read and
  // account/rateLimits/read methods. These are account-scoped by CODEX_HOME,
  // unlike local session files, so they remain correct even when two profiles
  // intentionally share a sessions directory.
  let liveUsage: Awaited<ReturnType<CodexAppServer['usage']>> | null = null;
  let liveLimits: Awaited<ReturnType<CodexAppServer['rateLimits']>> | null = null;
  if (account) {
    const appServer = new CodexAppServer(account.profileDir);
    try {
      const [usageResult, limitsResult] = await Promise.allSettled([
        appServer.usage(),
        appServer.rateLimits(),
      ]);
      if (usageResult.status === 'fulfilled') liveUsage = usageResult.value;
      if (limitsResult.status === 'fulfilled') liveLimits = limitsResult.value;
    } catch (err: unknown) {
      // The installed CLI may predate these read-only methods or be offline.
      // Preserve the verified session-log fallback rather than inventing data.
      serverLog.debug(
        { err: err instanceof Error ? err.message : String(err), accountId: account?.id },
        'Codex app-server usage/rateLimits unavailable',
      );
    } finally {
      appServer.close();
    }
  }

  const liveSnapshot = liveLimits?.rateLimits ?? null;
  const resolvedAttributionNote = codexAttributionNote(
    attributionNote,
    account?.plan,
    liveSnapshot?.planType ?? latestLimits?.plan,
  );
  const attributedSamples = resolvedAttributionNote ? [] : samples;
  const liveQuotas: QuotaWindow[] = [];
  const appendLiveQuota = (
    fallbackLabel: string,
    window?: { usedPercent?: number; windowMinutes?: number; resetsAt?: number } | null,
  ) => {
    if (!window || typeof window.usedPercent !== 'number') return;
    liveQuotas.push({
      label: codexQuotaLabel(window.windowMinutes, fallbackLabel),
      usedPercent: Math.max(0, Math.min(100, window.usedPercent)),
      windowMinutes: window.windowMinutes ?? null,
      resetsAt: window.resetsAt != null ? window.resetsAt * 1000 : null,
    });
  };
  appendLiveQuota('primary', liveSnapshot?.primary);
  appendLiveQuota('secondary', liveSnapshot?.secondary);
  const attributedQuotas =
    liveQuotas.length > 0 ? liveQuotas : resolvedAttributionNote ? [] : quotas;
  const liveDaily = normalizeProviderDailyUsage(
    (liveUsage?.dailyUsageBuckets ?? [])
      .filter((bucket) => typeof bucket.startDate === 'string' && typeof bucket.tokens === 'number')
      .map((bucket) => ({ date: bucket.startDate!.slice(0, 10), tokens: bucket.tokens! })),
    now,
  );
  const activityIsLive = liveDaily.length > 0;
  return withPricingSamples(
    {
      provider: 'codex',
      apiProviderName: CLI_API_PROVIDER_MAP['codex'],
      ...(account
        ? {
            accountId: account.id,
            accountLabel: account.label,
            ...(account.email ? { accountEmail: account.email } : {}),
          }
        : {}),
      available:
        activityIsLive || hasReportedUsage(attributedSamples) || attributedQuotas.length > 0,
      attribution: resolvedAttributionNote && !activityIsLive ? 'unavailable' : 'account',
      ...(resolvedAttributionNote && !activityIsLive
        ? { attributionNote: resolvedAttributionNote }
        : {}),
      planType: liveSnapshot?.planType ?? account?.plan ?? latestLimits?.plan,
      creditBalance: liveSnapshot?.credits?.balance ?? null,
      usageSource: activityIsLive ? 'codex-app-server' : 'local-session-history',
      ...(liveQuotas.length > 0 ? { quotaSource: 'live-cli-account' as const } : {}),
      windows: activityIsLive
        ? windowsFromDailyUsage(liveDaily, now)
        : windowsFromSamples(attributedSamples, now),
      dailyUsage: activityIsLive ? liveDaily : dailyUsageFromSamples(attributedSamples, now),
      quotas: attributedQuotas,
      byModel: byModelFromSamples(attributedSamples, now, makeApiEquivalentResolver('codex')),
      updatedAt: now,
    },
    attributedSamples,
  );
}

// ── GitHub Copilot CLI ────────────────────────────────────────────────────────
// ~/.copilot/session-state/<uuid>/events.jsonl — session.shutdown events carry
// data.modelMetrics[model].usage token totals for the whole session.

function readCopilot(now: number): CliUsageReport {
  const root = join(homedir(), '.copilot', 'session-state');
  const samples: UsageSample[] = [];
  if (existsSync(root)) {
    for (const file of walkJsonl(root, now - SCAN_HORIZON_MS)) {
      if (!file.endsWith('events.jsonl')) continue;
      let st: import('node:fs').Stats;
      try {
        st = statSync(file);
      } catch (err: unknown) {
        serverLog.debug(
          { err: err instanceof Error ? err.message : String(err), file },
          'Failed to stat copilot events file',
        );
        continue;
      }
      let text: string;
      try {
        text = readFileSync(file, 'utf8');
      } catch (err: unknown) {
        serverLog.debug(
          { err: err instanceof Error ? err.message : String(err), file },
          'Failed to read copilot events file',
        );
        continue;
      }
      for (const line of text.split('\n')) {
        if (!line.includes('modelMetrics')) continue;
        try {
          const row = JSON.parse(line) as {
            data?: {
              modelMetrics?: Record<
                string,
                {
                  usage?: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number };
                }
              >;
            };
          };
          for (const [model, m] of Object.entries(row.data?.modelMetrics ?? {})) {
            const u = m.usage;
            if (!u) continue;
            samples.push({
              ts: st.mtimeMs,
              model,
              tokensIn: u.inputTokens ?? 0,
              tokensOut: u.outputTokens ?? 0,
              cacheRead: u.cacheReadTokens ?? 0,
              cacheReadIncludedInTokensIn: false,
              cacheReadEvidence: true,
            });
          }
        } catch (err: unknown) {
          /* skip */
          serverLog.debug(
            { err: err instanceof Error ? err.message : String(err) },
            'Failed to parse copilot events JSONL line',
          );
        }
      }
    }
  }
  return withPricingSamples(
    {
      provider: 'copilot',
      apiProviderName: CLI_API_PROVIDER_MAP['copilot'],
      available: hasReportedUsage(samples),
      attribution: 'account',
      windows: windowsFromSamples(samples, now),
      dailyUsage: dailyUsageFromSamples(samples, now),
      quotas: [],
      byModel: byModelFromSamples(samples, now, makeApiEquivalentResolver('copilot')),
      updatedAt: now,
    },
    samples,
  );
}

// ── xAI Grok CLI ─────────────────────────────────────────────────────────────
// ~/.grok/sessions/<cwd>/<session>/signals.json — per-session context token
// totals + models used. Coarser than per-turn logs but real.

function readGrok(now: number): CliUsageReport {
  const root = join(homedir(), '.grok', 'sessions');
  const samples: UsageSample[] = [];
  if (existsSync(root)) {
    const stack = [root];
    while (stack.length) {
      const dir = stack.pop()!;
      let entries: import('node:fs').Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch (err: unknown) {
        serverLog.debug(
          { err: err instanceof Error ? err.message : String(err), dir },
          'Failed to read grok sessions directory',
        );
        continue;
      }
      for (const e of entries) {
        const full = join(dir, e.name);
        if (e.isDirectory()) stack.push(full);
        else if (e.name === 'signals.json') {
          try {
            const st = statSync(full);
            if (now - st.mtimeMs > SCAN_HORIZON_MS) continue;
            const j = JSON.parse(readFileSync(full, 'utf8')) as {
              contextTokensUsed?: number;
              modelsUsed?: string[];
            };
            // The counter covers the session. A multi-model session provides
            // no evidence for splitting that total across the listed models.
            const model = j.modelsUsed?.length === 1 ? j.modelsUsed[0]?.trim() : null;
            if (typeof j.contextTokensUsed === 'number' && j.contextTokensUsed > 0) {
              samples.push({
                ts: st.mtimeMs,
                model: model || null,
                tokensIn: j.contextTokensUsed,
                tokensOut: 0,
                cacheRead: 0,
              });
            }
          } catch (err: unknown) {
            /* skip */
            serverLog.debug(
              { err: err instanceof Error ? err.message : String(err), file: full },
              'Failed to parse grok signals.json',
            );
          }
        }
      }
    }
  }
  return withPricingSamples(
    {
      provider: 'grok',
      apiProviderName: CLI_API_PROVIDER_MAP['grok'],
      available: hasReportedUsage(samples),
      attribution: 'account',
      usagePrecision: 'input-context-only',
      windows: windowsFromSamples(samples, now),
      dailyUsage: dailyUsageFromSamples(samples, now),
      quotas: [],
      byModel: byModelFromSamples(samples, now, makeApiEquivalentResolver('grok')),
      updatedAt: now,
    },
    samples,
  );
}

// ── Subscription quota fetchers (live, cached) ───────────────────────────────

const quotaCache = new Map<string, { at: number; quotas: QuotaWindow[]; plan?: string }>();
export const CLI_QUOTA_TTL_MS = 60_000;
const QUOTA_TIMEOUT_MS = 5_000;

function isQuotaCacheFresh(
  hit: { at: number; quotas: QuotaWindow[] } | undefined,
  now: number,
): boolean {
  if (!hit || now - hit.at >= CLI_QUOTA_TTL_MS) return false;
  return hit.quotas.every((q) => q.resetsAt == null || q.resetsAt > now);
}

/** Claude subscription quota via the CLI's own OAuth credential — the same
 *  data /usage shows (read-only status; no inference goes through this). */
async function fetchClaudeQuota(forceRefresh = false): Promise<void> {
  const hit = quotaCache.get('claude');
  if (!forceRefresh && isQuotaCacheFresh(hit, Date.now())) return;
  try {
    const credPath = join(homedir(), '.claude', '.credentials.json');
    if (!existsSync(credPath)) return;
    const creds = JSON.parse(readFileSync(credPath, 'utf8')) as {
      claudeAiOauth?: { accessToken?: string };
    };
    const token = creds.claudeAiOauth?.accessToken;
    if (!token) return;
    const res = await fetch('https://api.anthropic.com/api/oauth/usage', {
      headers: {
        Authorization: `Bearer ${token}`,
        'anthropic-beta': 'oauth-2025-04-20',
      },
      signal: AbortSignal.timeout(QUOTA_TIMEOUT_MS),
    });
    if (!res.ok) return;
    const j = (await res.json()) as Record<
      string,
      { utilization?: number; resets_at?: string } | undefined
    >;
    const quotas: QuotaWindow[] = [];
    const add = (key: string, label: string, mins: number | null) => {
      const w = j[key];
      if (w && typeof w.utilization === 'number' && Number.isFinite(w.utilization)) {
        quotas.push({
          label,
          usedPercent: Math.max(0, Math.min(100, w.utilization)),
          resetsAt: w.resets_at ? Date.parse(w.resets_at) : null,
          windowMinutes: mins,
        });
      }
    };
    add('five_hour', '5-hour', 300);
    add('seven_day', 'weekly', 10080);
    add('seven_day_sonnet', 'weekly (Sonnet)', 10080);
    if (quotas.length) quotaCache.set('claude', { at: Date.now(), quotas });
  } catch (err: unknown) {
    /* endpoint is undocumented — degrade silently */
    serverLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'Claude quota endpoint unavailable',
    );
  }
}

/** Copilot monthly quota via copilot_internal/user (the CLI's own source). */
async function fetchCopilotQuota(ghToken: string | undefined, forceRefresh = false): Promise<void> {
  if (!ghToken) return;
  const hit = quotaCache.get('copilot');
  if (!forceRefresh && isQuotaCacheFresh(hit, Date.now())) return;
  try {
    const res = await fetch('https://api.github.com/copilot_internal/user', {
      headers: { Authorization: `Bearer ${ghToken}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(QUOTA_TIMEOUT_MS),
    });
    if (!res.ok) return;
    const j = (await res.json()) as {
      copilot_plan?: string;
      quota_snapshots?: Record<
        string,
        { percent_remaining?: number; unlimited?: boolean; quota_reset_at?: string } | undefined
      >;
    };
    const quotas: QuotaWindow[] = [];
    for (const [name, q] of Object.entries(j.quota_snapshots ?? {})) {
      if (!q || q.unlimited || typeof q.percent_remaining !== 'number') continue;
      quotas.push({
        label: `monthly ${name.replace(/_/g, ' ')}`,
        usedPercent: Math.max(0, Math.min(100, 100 - q.percent_remaining)),
        resetsAt: q.quota_reset_at ? Date.parse(q.quota_reset_at) : null,
        windowMinutes: null,
      });
    }
    if (quotas.length) quotaCache.set('copilot', { at: Date.now(), quotas, plan: j.copilot_plan });
  } catch (err: unknown) {
    /* internal endpoint — degrade silently */
    serverLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'Copilot quota endpoint unavailable',
    );
  }
}

// ── Antigravity ───────────────────────────────────────────────────────────────
// The agy CLI stores conversations as protobuf-encoded SQLite + JSONL transcripts
// that don't expose per-turn token counts in a parseable format.  Instead, we
// derive usage windows from Koryphaios's own credit-accountant DB (which records
// every provider stream's usage_update events with timestamps) and report the
// live per-group quota from the agy CLI's own `/usage` command.

async function readAntigravity(now: number): Promise<CliUsageReport> {
  // 1. Token usage windows from the credit-accountant DB
  let samples: UsageSample[] = [];
  try {
    const rows = getUsageSamplesByProvider('antigravity', now - SCAN_HORIZON_MS);
    samples = rows.map((r) => ({
      ts: r.ts,
      model: r.model,
      tokensIn: r.tokensIn,
      tokensOut: r.tokensOut,
      cacheRead: 0,
    }));
  } catch (err: unknown) {
    // Expected when the credit DB hasn't been initialized yet.
    serverLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'readAntigravity: credit DB unavailable',
    );
  }

  // 2. Live per-group quota from the account's supported agy /usage command.
  // Do this at Billing refresh time rather than relying only on the provider's
  // model-cache refresh, so the displayed limit is current account data.
  const quotas: QuotaWindow[] = [];
  try {
    const groups = await fetchAntigravityQuotaGroups();
    if (groups) {
      for (const group of groups) {
        for (const bucket of group.buckets) {
          const mins = bucket.window === 'weekly' ? 10080 : bucket.window === '5h' ? 300 : null;
          quotas.push({
            label: `${group.name} ${bucket.name}`,
            usedPercent: Math.max(
              0,
              Math.min(100, Math.round((1 - bucket.remainingFraction) * 100)),
            ),
            resetsAt: bucket.resetTime ? Date.parse(bucket.resetTime) : null,
            windowMinutes: mins,
          });
        }
      }
    }
  } catch (err: unknown) {
    serverLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'readAntigravity: quota fetch failed',
    );
  }

  return withPricingSamples(
    {
      provider: 'antigravity',
      apiProviderName: CLI_API_PROVIDER_MAP['antigravity'],
      available: hasReportedUsage(samples) || quotas.length > 0,
      attribution: 'account',
      // Only claim a token source when there actually is one. With a freshly
      // connected account the report is live quota and nothing else; labelling
      // that "local-session-history" would claim Koryphaios recorded usage it
      // never saw.
      ...(hasReportedUsage(samples) ? { usageSource: 'local-session-history' as const } : {}),
      ...(quotas.length > 0 ? { quotaSource: 'live-cli-account' as const } : {}),
      windows: windowsFromSamples(samples, now),
      dailyUsage: dailyUsageFromSamples(samples, now),
      quotas,
      byModel: byModelFromSamples(samples, now, makeApiEquivalentResolver('antigravity')),
      updatedAt: now,
    },
    samples,
  );
}

// ── Cursor CLI ────────────────────────────────────────────────────────────────
// Cursor's agent-transcripts (~/.cursor/projects/<cwd>/agent-transcripts/<uuid>/*.jsonl)
// carry user/assistant messages and turn_ended events but NO per-turn token
// counts. The CursorProvider DOES emit usage_update events that the credit
// accountant records, so we derive all usage windows from the credit DB —
// the same approach used for antigravity. Multi-account Cursor profiles are
// discovered via cli-accounts (~/.cursor, ~/.cursor2, …).

function readCursorFromCreditDb(now: number, account?: DiscoveredCliAccount): CliUsageReport {
  let samples: UsageSample[] = [];
  try {
    const rows = getUsageSamplesByProvider('cursor', now - SCAN_HORIZON_MS);
    // When multiple Cursor profiles share the same credit DB, we cannot
    // attribute individual samples to a specific profile. Report aggregate
    // usage only for the primary profile and mark others unavailable.
    if (account) {
      // Per-account attribution requires an accountId filter in the credit DB;
      // the current schema stores accountId but the cursor provider does not
      // emit it. Show aggregate under the first profile only.
      const cursorAccounts = discoverCliAccounts().filter((a) => a.provider === 'cursor');
      const isFirst = cursorAccounts[0]?.id === account.id;
      if (!isFirst) {
        return {
          provider: 'cursor',
          apiProviderName: CLI_API_PROVIDER_MAP['cursor'],
          accountId: account.id,
          accountLabel: account.label,
          ...(account.email ? { accountEmail: account.email } : {}),
          available: false,
          attribution: 'unavailable',
          attributionNote:
            'Cursor profiles share a single local usage history; per-account attribution is not available',
          windows: [],
          dailyUsage: [],
          quotas: [],
          byModel: [],
          updatedAt: now,
        };
      }
    }
    samples = rows.map((r) => ({
      ts: r.ts,
      model: r.model,
      tokensIn: r.tokensIn,
      tokensOut: r.tokensOut,
      cacheRead: 0,
    }));
  } catch (err: unknown) {
    serverLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'readCursor: credit DB unavailable',
    );
  }

  return withPricingSamples(
    {
      provider: 'cursor',
      apiProviderName: CLI_API_PROVIDER_MAP['cursor'],
      ...(account
        ? {
            accountId: account.id,
            accountLabel: account.label,
            ...(account.email ? { accountEmail: account.email } : {}),
          }
        : {}),
      available: hasReportedUsage(samples),
      attribution: 'account',
      usageSource: 'local-session-history',
      windows: windowsFromSamples(samples, now),
      dailyUsage: dailyUsageFromSamples(samples, now),
      quotas: [],
      byModel: byModelFromSamples(samples, now, makeApiEquivalentResolver('cursor')),
      updatedAt: now,
    },
    samples,
  );
}

// ── Devin CLI ─────────────────────────────────────────────────────────────────
// Devin stores ATIF-v1.7 transcripts at ~/.local/share/devin/cli/transcripts/*.json
// Each transcript has agent.model_name and final_metrics with total_prompt_tokens,
// total_completion_tokens, and total_cached_tokens. Steps carry timestamps.
// We use the file's mtime as the sample timestamp and final_metrics as the
// session-level token totals (one sample per transcript).

/** Map an ATIF `final_metrics` block to billing tokens.
 * `total_prompt_tokens` already includes the cached subset — real exports show
 * cached < prompt on every agent step and per-turn totals (e.g. prompt
 * 1,822,621 / cached 1,740,260). Adding it again bills cache-read tokens twice. */
export function devinAtifFinalMetricsTokens(metrics: {
  total_prompt_tokens?: number;
  total_completion_tokens?: number;
  total_cached_tokens?: number;
}): { tokensIn: number; tokensOut: number; cacheRead: number } {
  return {
    tokensIn: metrics.total_prompt_tokens ?? 0,
    tokensOut: metrics.total_completion_tokens ?? 0,
    cacheRead: metrics.total_cached_tokens ?? 0,
  };
}

async function readDevin(
  now: number,
  account?: DiscoveredCliAccount,
  forceRefresh = false,
): Promise<CliUsageReport> {
  // Live plan/quota from the CLI's own GetUserStatus account RPC. Failure is
  // non-fatal: the transcript history below still reports, just without
  // limits or a plan label.
  const accountStatus = await getDevinAccountSnapshot(forceRefresh).catch(() => null);
  const quotas: QuotaWindow[] = [];
  if (accountStatus?.dailyQuota && !accountStatus.dailyQuota.hidden) {
    quotas.push({
      label: 'Daily quota',
      usedPercent: Math.max(0, Math.min(100, 100 - accountStatus.dailyQuota.remainingPercent)),
      resetsAt: accountStatus.dailyQuota.resetAtMs,
      windowMinutes: 24 * 60,
    });
  }
  if (accountStatus?.weeklyQuota && !accountStatus.weeklyQuota.hidden) {
    quotas.push({
      label: 'Weekly quota',
      usedPercent: Math.max(0, Math.min(100, 100 - accountStatus.weeklyQuota.remainingPercent)),
      resetsAt: accountStatus.weeklyQuota.resetAtMs,
      windowMinutes: 7 * 24 * 60,
    });
  }
  const transcriptRoot = join(homedir(), '.local', 'share', 'devin', 'cli', 'transcripts');
  const samples: UsageSample[] = [];
  if (existsSync(transcriptRoot)) {
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(transcriptRoot, { withFileTypes: true });
    } catch (err: unknown) {
      serverLog.debug(
        { err: err instanceof Error ? err.message : String(err) },
        'readDevin: readdir transcripts failed',
      );
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.name.endsWith('.json')) continue;
      const file = join(transcriptRoot, entry.name);
      try {
        const st = await stat(file);
        if (now - st.mtimeMs > SCAN_HORIZON_MS) continue;
        const text = await readFile(file, 'utf8');
        const data = JSON.parse(text) as {
          agent?: { model_name?: string };
          final_metrics?: {
            total_prompt_tokens?: number;
            total_completion_tokens?: number;
            total_cached_tokens?: number;
          };
        };
        const model = data.agent?.model_name?.trim();
        const metrics = data.final_metrics;
        if (!model || !metrics) continue;
        const tokens = devinAtifFinalMetricsTokens(metrics);
        if (tokens.tokensIn > 0 || tokens.tokensOut > 0) {
          samples.push({
            ts: st.mtimeMs,
            model,
            tokensIn: tokens.tokensIn,
            tokensOut: tokens.tokensOut,
            cacheRead: tokens.cacheRead,
            cacheReadIncludedInTokensIn: true,
            cacheReadEvidence: true,
          });
        }
      } catch (err: unknown) {
        serverLog.debug(
          { err: err instanceof Error ? err.message : String(err), file },
          'readDevin: transcript parse failed',
        );
      }
    }
  }

  return withPricingSamples(
    {
      provider: 'devin',
      apiProviderName: CLI_API_PROVIDER_MAP['devin'],
      ...(account
        ? {
            accountId: account.id,
            accountLabel: account.label,
            ...(account.email ? { accountEmail: account.email } : {}),
          }
        : {}),
      available: hasReportedUsage(samples) || quotas.length > 0,
      attribution: 'account',
      ...(hasReportedUsage(samples) ? { usageSource: 'local-session-history' as const } : {}),
      ...(accountStatus?.planType ? { planType: accountStatus.planType } : {}),
      ...(quotas.length > 0 ? { quotaSource: 'live-cli-account' as const } : {}),
      windows: windowsFromSamples(samples, now),
      dailyUsage: dailyUsageFromSamples(samples, now),
      quotas,
      byModel: byModelFromSamples(samples, now, makeApiEquivalentResolver('devin')),
      updatedAt: now,
    },
    samples,
  );
}

// ── Kimi Code CLI ─────────────────────────────────────────────────────────────
// Kimi stores sessions at ~/.kimi/sessions/<hash>/<uuid>/{wire.jsonl,context.jsonl}
// wire.jsonl has StatusUpdate events with token_usage (input_other, output,
// input_cache_read, input_cache_creation) and a float timestamp. We parse each
// StatusUpdate as an aggregate sample. These events omit the serving model.

async function readKimiCode(now: number, account?: DiscoveredCliAccount): Promise<CliUsageReport> {
  const sessionsRoot = join(homedir(), '.kimi', 'sessions');
  const samples: UsageSample[] = [];

  if (existsSync(sessionsRoot)) {
    let sessionDirs: import('node:fs').Dirent[];
    try {
      sessionDirs = readdirSync(sessionsRoot, { withFileTypes: true });
    } catch (err: unknown) {
      serverLog.debug(
        { err: err instanceof Error ? err.message : String(err) },
        'readKimiCode: readdir sessions failed',
      );
      sessionDirs = [];
    }
    for (const sessionDir of sessionDirs) {
      if (!sessionDir.isDirectory()) continue;
      const sessionPath = join(sessionsRoot, sessionDir.name);
      let convDirs: import('node:fs').Dirent[];
      try {
        convDirs = readdirSync(sessionPath, { withFileTypes: true });
      } catch (err: unknown) {
        serverLog.debug(
          { err: err instanceof Error ? err.message : String(err), dir: sessionPath },
          'readKimiCode: readdir conversation dir failed',
        );
        continue;
      }
      for (const convDir of convDirs) {
        if (!convDir.isDirectory()) continue;
        const wirePath = join(sessionPath, convDir.name, 'wire.jsonl');
        if (!existsSync(wirePath)) continue;
        try {
          const st = await stat(wirePath);
          if (now - st.mtimeMs > SCAN_HORIZON_MS) continue;
          const text = await readFile(wirePath, 'utf8');
          for (const line of text.split('\n')) {
            if (!line.includes('StatusUpdate')) continue;
            try {
              const row = JSON.parse(line) as {
                timestamp?: number;
                message?: {
                  type?: string;
                  payload?: {
                    token_usage?: {
                      input_other?: number;
                      output?: number;
                      input_cache_read?: number;
                      input_cache_creation?: number;
                    };
                  };
                };
              };
              if (row.message?.type !== 'StatusUpdate') continue;
              // Kimi timestamps are float seconds; floor to avoid rounding
              // up into the next second bucket.
              const ts = typeof row.timestamp === 'number' ? Math.floor(row.timestamp * 1000) : NaN;
              if (!Number.isFinite(ts) || now - ts > SCAN_HORIZON_MS) continue;
              const usage = row.message.payload?.token_usage;
              if (!usage) continue;
              const tokensIn =
                (usage.input_other ?? 0) +
                (usage.input_cache_read ?? 0) +
                (usage.input_cache_creation ?? 0);
              const tokensOut = usage.output ?? 0;
              if (tokensIn > 0 || tokensOut > 0) {
                samples.push({
                  ts,
                  model: null,
                  tokensIn,
                  tokensOut,
                  cacheRead: usage.input_cache_read ?? 0,
                  cacheReadIncludedInTokensIn: true,
                  cacheReadEvidence: true,
                });
              }
            } catch (err: unknown) {
              serverLog.debug(
                { err: err instanceof Error ? err.message : String(err) },
                'readKimiCode: StatusUpdate line parse failed',
              );
            }
          }
        } catch (err: unknown) {
          serverLog.debug(
            { err: err instanceof Error ? err.message : String(err), file: wirePath },
            'readKimiCode: wire.jsonl read failed',
          );
        }
      }
    }
  }

  return {
    provider: 'kimicode',
    ...(account
      ? {
          accountId: account.id,
          accountLabel: account.label,
          ...(account.email ? { accountEmail: account.email } : {}),
        }
      : {}),
    available: hasReportedUsage(samples),
    attribution: 'account',
    usageSource: 'local-session-history',
    windows: windowsFromSamples(samples, now),
    dailyUsage: dailyUsageFromSamples(samples, now),
    quotas: [],
    byModel: [],
    updatedAt: now,
  };
}

// ── Freebuff ─────────────────────────────────────────────────────────────────
// The PTY adapter reads the selected model's exact input-context count from
// Freebuff's own log before every request. The qualified CLI does not write
// upstream output-token usage, so Billing labels the equivalent value as an
// input-only figure instead of estimating output from response text.

async function readFreebuff(
  now: number,
  account?: ReturnType<typeof discoverFreebuffAccounts>[number],
  forceRefresh = false,
): Promise<CliUsageReport | null> {
  const accounts = discoverFreebuffAccounts();
  if (accounts.length === 0 && !detectFreebuffCLILogin()) return null;
  const selectedAccount = account ?? (accounts.length === 1 ? accounts[0] : undefined);
  const accountSnapshotJob = selectedAccount
    ? getFreebuffAccountSnapshot(selectedAccount.profileDir, forceRefresh)
    : Promise.resolve(undefined);

  let samples: UsageSample[] = [];
  try {
    samples = getUsageSamplesByProvider(
      'freebuff',
      now - SCAN_HORIZON_MS,
      selectedAccount
        ? { accountId: selectedAccount.id, includeUnattributed: accounts.length === 1 }
        : undefined,
    ).map((row) => ({
      ...row,
      cacheRead: 0,
    }));
  } catch (err: unknown) {
    serverLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'readFreebuff: credit DB unavailable',
    );
  }

  let models: Array<{
    id: string;
    name: string;
    apiModelId?: string;
    contextWindow: number;
    contextVerified?: boolean;
  }> = [];
  let providerAvailable = false;
  try {
    const provider = getContext().providers.get('freebuff');
    if (provider) {
      await withTimeout(Promise.resolve(provider.refreshModels?.()), MODEL_REFRESH_TIMEOUT_MS);
      models = provider
        .listModels()
        .filter((model) => !selectedAccount || model.accountId === selectedAccount.id);
      providerAvailable = provider.isAvailable();
    }
  } catch (err: unknown) {
    serverLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'readFreebuff: installed model metadata unavailable',
    );
  }

  // OpenRouter's unauthenticated official catalog is the pricing source for
  // Freebuff inference equivalents. Availability and context limits still
  // come from the installed Freebuff picker above.
  const pricingCatalog = await getOpenRouterPricingCatalog();
  const monthCutoff = now - 30 * DAY_MS;
  const freebuffResolvedByModel = new Map<
    string,
    { official: OpenRouterModelPricing; displayName?: string }
  >();
  const byModel = byModelFromSamples(samples, now).map((entry) => {
    const catalogModel = models.find(
      (model) => model.id === entry.model || model.apiModelId === entry.model,
    );
    const pickerModelId = catalogModel?.apiModelId ?? catalogModel?.id ?? entry.model;
    const displayName = catalogModel?.name ?? getFreebuffModelDisplayName(entry.model);
    const official = pricingCatalog
      ? resolveFreebuffOpenRouterPricing(pricingCatalog, pickerModelId, displayName)
      : null;
    if (official) {
      freebuffResolvedByModel.set(entry.model, { official, displayName });
    }
    const requestTokens = samples
      .filter(
        (sample) =>
          sample.model === entry.model &&
          sample.ts >= monthCutoff &&
          sample.ts <= now &&
          sample.tokensIn > 0,
      )
      .map((sample) => sample.tokensIn);
    const quote = official ? quoteOpenRouterInput(official, requestTokens) : null;
    return {
      ...entry,
      ...(displayName ? { displayName } : {}),
      ...(quote ? { apiEquivalent: quote.officialModelId, apiProvider: 'openrouter' } : {}),
      ...(catalogModel?.contextVerified && catalogModel.contextWindow >= 1_024
        ? { contextWindow: catalogModel.contextWindow }
        : {}),
      ...(quote
        ? {
            apiValueUsd: quote.freshInputUsd,
            apiValueCoverage: 'input-only' as const,
            apiValueMinUsd: quote.minimumInputUsd,
            apiValueMaxUsd: quote.maximumInputUsd,
            apiFreshInputValueUsd: quote.freshInputUsd,
            apiFreshValueUsd: quote.freshInputUsd,
            promptUsdPerMillion: quote.promptUsdPerMillion,
            ...(quote.completionUsdPerMillion !== undefined
              ? { completionUsdPerMillion: quote.completionUsdPerMillion }
              : {}),
            ...(quote.cacheReadUsdPerMillion !== undefined
              ? { cacheReadUsdPerMillion: quote.cacheReadUsdPerMillion }
              : {}),
            ...(quote.cacheWriteUsdPerMillion !== undefined
              ? { cacheWriteUsdPerMillion: quote.cacheWriteUsdPerMillion }
              : {}),
            pricingHasThresholds: quote.hasThresholdOverrides,
          }
        : {}),
    };
  });
  const pricedRows = byModel.filter((entry) => entry.apiValueUsd !== undefined);
  const apiFreshInputValueUsd = pricedRows.reduce(
    (total, entry) => total + entry.apiFreshInputValueUsd!,
    0,
  );
  const apiValueMinUsd = pricedRows.reduce((total, entry) => total + entry.apiValueMinUsd!, 0);
  const apiValueMaxUsd = pricedRows.reduce((total, entry) => total + entry.apiValueMaxUsd!, 0);
  const uniqueCatalog = new Map<string, NonNullable<CliUsageReport['modelCatalog']>[number]>();
  for (const model of models) {
    const id = model.apiModelId ?? model.id;
    if (uniqueCatalog.has(id)) continue;
    const official = pricingCatalog
      ? resolveFreebuffOpenRouterPricing(pricingCatalog, id, model.name)
      : null;
    uniqueCatalog.set(id, {
      model: id,
      name: model.name,
      ...(model.contextVerified && model.contextWindow >= 1_024
        ? { contextWindow: model.contextWindow }
        : {}),
      contextVerified: model.contextVerified === true && model.contextWindow >= 1_024,
      ...(official
        ? {
            apiEquivalent: official.id,
            promptUsdPerMillion: official.prompt * 1_000_000,
            ...(official.completion !== undefined
              ? { completionUsdPerMillion: official.completion * 1_000_000 }
              : {}),
            ...(official.inputCacheRead !== undefined
              ? { cacheReadUsdPerMillion: official.inputCacheRead * 1_000_000 }
              : {}),
            ...(official.inputCacheWrite !== undefined
              ? { cacheWriteUsdPerMillion: official.inputCacheWrite * 1_000_000 }
              : {}),
            pricingHasThresholds: official.overrides.length > 0,
          }
        : {}),
    });
  }

  const windowDurationByPeriod = new Map<string, number>(WINDOWS_MS);
  const windows = windowsFromSamples(samples, now).map((win) => {
    const ms = windowDurationByPeriod.get(win.period);
    if (!ms) return win;
    const winCutoff = now - ms;
    const pricedWinModels: UsageWindowModel[] = (win.byModel ?? []).map((m) => {
      const resolved = freebuffResolvedByModel.get(m.model);
      if (!resolved) return m;
      const winRequestTokens = samples
        .filter(
          (sample) =>
            sample.model === m.model &&
            sample.ts >= winCutoff &&
            sample.ts <= now &&
            sample.tokensIn > 0,
        )
        .map((sample) => sample.tokensIn);
      const quote = quoteOpenRouterInput(resolved.official, winRequestTokens);
      return {
        ...m,
        ...(resolved.displayName ? { displayName: resolved.displayName } : {}),
        apiEquivalent: quote.officialModelId,
        apiProvider: 'openrouter',
        apiValueUsd: quote.freshInputUsd,
      };
    });
    const pricedInWin = pricedWinModels.filter((m) => m.apiValueUsd !== undefined);
    const winApiValueUsd =
      win.tokensIn + win.tokensOut <= 0
        ? pricedRows.length > 0
          ? 0
          : undefined
        : pricedInWin.length > 0
          ? pricedInWin.reduce((sum, m) => sum + m.apiValueUsd!, 0)
          : undefined;
    return {
      ...win,
      ...(winApiValueUsd !== undefined ? { apiValueUsd: winApiValueUsd } : {}),
      byModel: pricedWinModels,
    };
  });

  const accountSnapshot = await accountSnapshotJob;
  return {
    provider: 'freebuff',
    ...(selectedAccount
      ? { accountId: selectedAccount.id, accountLabel: selectedAccount.label }
      : {}),
    ...(accountSnapshot
      ? { freebuffAccount: accountSnapshot, planType: accountSnapshot.planType }
      : {}),
    available: providerAvailable || hasReportedUsage(samples) || !!accountSnapshot?.hours,
    attribution: 'account',
    usageSource: 'kory-provider-events',
    usagePrecision: 'input-context-only',
    apiProviderName: 'openrouter',
    cacheAccounting: 'unavailable',
    ...(pricingCatalog
      ? { pricingSource: 'openrouter-live' as const, pricingUpdatedAt: pricingCatalog.fetchedAt }
      : {}),
    ...(pricedRows.length > 0
      ? {
          apiValueUsd: apiFreshInputValueUsd,
          apiValueCoverage: 'input-only' as const,
          apiValueMinUsd,
          apiValueMaxUsd,
          apiFreshInputValueUsd,
          apiFreshValueUsd: apiFreshInputValueUsd,
        }
      : {}),
    windows,
    dailyUsage: dailyUsageFromSamples(samples, now),
    quotas: [],
    byModel,
    modelCatalog: providerAvailable ? [...uniqueCatalog.values()] : [],
    updatedAt: now,
  };
}

// ── Public API ────────────────────────────────────────────────────────────────

async function collectCliUsageReports(opts?: {
  githubToken?: string;
  forceRefresh?: boolean;
}): Promise<CliUsageReport[]> {
  if (!opts?.forceRefresh && cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.reports;
  const now = Date.now();

  // Kick live quota fetches in parallel with the local log scans.
  const quotaJobs = Promise.allSettled([
    fetchClaudeQuota(opts?.forceRefresh),
    fetchCopilotQuota(opts?.githubToken, opts?.forceRefresh),
  ]);

  const reports: CliUsageReport[] = [];
  const allAccounts = discoverCliAccounts();

  // ── Codex: per-account readers with shared-history attribution guards ──────
  const codexAccounts = allAccounts.filter((account) => account.provider === 'codex');
  const codexAttribution = codexSessionAttribution(codexAccounts);
  const codexReaders = (codexAccounts.length > 0 ? codexAccounts : [undefined]).map((account) => {
    if (!account) return (at: number) => readCodex(at);
    // A symlinked/shared sessions directory cannot tell us which subscription
    // performed a turn. Never copy the owner's usage or quota onto another
    // login just because the auth homes are separate.
    return (at: number) => readCodex(at, account, codexAttribution.get(account.id));
  });

  // ── Cursor: per-account readers (credit DB is aggregate; secondary profiles
  //    get an explicit unavailable attribution) ───────────────────────────────
  const cursorAccounts = allAccounts.filter((account) => account.provider === 'cursor');
  const cursorReaders = (cursorAccounts.length > 0 ? cursorAccounts : [undefined]).map(
    (account) => (at: number) => readCursorFromCreditDb(at, account),
  );

  // ── Devin: per-account readers (transcripts are shared across profiles) ────
  const devinAccounts = allAccounts.filter((account) => account.provider === 'devin');
  const devinReaders = (devinAccounts.length > 0 ? devinAccounts : [undefined]).map(
    (account) => (at: number) => readDevin(at, account, opts?.forceRefresh),
  );

  // ── Kimi Code: per-account readers ─────────────────────────────────────────
  const kimiAccounts = allAccounts.filter((account) => account.provider === 'kimicode');
  const kimiReaders = (kimiAccounts.length > 0 ? kimiAccounts : [undefined]).map(
    (account) => (at: number) => readKimiCode(at, account),
  );
  const freebuffAccounts = discoverFreebuffAccounts();
  const freebuffReaders = (freebuffAccounts.length > 0 ? freebuffAccounts : [undefined]).map(
    (account) => (at: number) => readFreebuff(at, account, opts?.forceRefresh),
  );

  const readers: Array<(now: number) => CliUsageReport | null | Promise<CliUsageReport | null>> = [
    readClaude,
    ...codexReaders,
    readCopilot,
    readGrok,
    readAntigravity,
    ...cursorReaders,
    ...devinReaders,
    ...kimiReaders,
    ...freebuffReaders,
  ];
  const results = await Promise.allSettled(
    readers.map((reader) =>
      withTimeout(
        Promise.resolve().then(() => reader(now)),
        READER_TIMEOUT_MS,
      ),
    ),
  );
  await quotaJobs;
  for (const result of results) {
    if (result.status !== 'fulfilled' || !result.value) continue;
    const report = result.value;
    const cachedQuota = quotaCache.get(report.provider);
    if (cachedQuota) {
      const activeCached = filterActiveQuotas(cachedQuota.quotas, now);
      if (activeCached.length > 0) {
        report.quotas = [
          ...activeCached,
          ...report.quotas.filter((x) => !activeCached.some((y) => y.label === x.label)),
        ];
        report.quotaSource = 'live-cli-account';
        report.available = true;
      }
      if (cachedQuota.plan && !report.planType) report.planType = cachedQuota.plan;
    }
    if (
      report.available ||
      report.accountId !== undefined ||
      report.provider === 'freebuff' ||
      report.quotas.length > 0 ||
      report.attribution === 'unavailable'
    ) {
      reports.push(report);
    }
  }
  await Promise.allSettled(
    reports.map(async (report) => {
      const samples = pricingSamplesByReport.get(report);
      if (samples) await applyOpenRouterEquivalentPricing(report, samples, now);
    }),
  );
  const covered = reports.map(attachCliHistoryCoverage);
  cached = { at: now, reports: covered };
  return covered;
}

/** Filter only provider identity; never alter or merge per-account reports. */
export function filterCliUsageReports(
  reports: CliUsageReport[],
  excluded: ReadonlySet<string>,
): CliUsageReport[] {
  return reports.filter((report) => !excluded.has(report.provider.trim().toLowerCase()));
}

/**
 * Billing polls while an expensive first local-history scan is still running.
 * Coalesce those requests so opening the drawer never starts several scans of
 * the same CLI histories at once.
 */
export function getCliUsageReports(opts?: {
  githubToken?: string;
  forceRefresh?: boolean;
}): Promise<CliUsageReport[]> {
  if (!opts?.forceRefresh && cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return Promise.resolve(cached.reports);
  }
  if (!inFlight) {
    inFlight = collectCliUsageReports(opts).finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}
