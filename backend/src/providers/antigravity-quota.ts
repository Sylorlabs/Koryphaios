// Antigravity quota fetcher — uses the agy CLI's built-in `/usage` slash
// command to get live per-group quota without hardcoding.
//
// The agy CLI (≥1.1.11) supports non-interactive slash commands in print mode:
//   agy --print "/usage" --output-format json
// This returns structured JSON with quota groups (Gemini Models, Claude and
// GPT models), each with weekly and 5-hour limit buckets containing
// remaining_fraction (0–1) and reset_time (ISO 8601).
//
// The quota is per-GROUP, not per-model: all Gemini models share one quota
// pool, and all Claude/GPT models share another. We map each model from
// `agy models` to its group so the UI can show the right remaining fraction.

import type { ModelQuota } from '@koryphaios/shared';
import { spawn } from 'node:child_process';
import { providerLog } from '../logger';
import { whichBinary } from './cli-detection';
import {
  antigravityProbeAuthBlocked,
  antigravityProbeEnv,
  hasAntigravityPortableLogin,
  markAntigravityProbeAuthBlocked,
} from './cli-bridges';
import { terminateChildProcess } from './terminate-child';

/** Retained-stdout cap for the /usage probe — a flooding CLI must not grow
 *  this buffer for the whole probe window. The usage JSON is a few KB;
 *  truncation only degrades this probe's own parse, which already fails
 *  closed to null. */
const AGY_USAGE_STDOUT_CAP = 64 * 1024;

/** Quota info for a group of models (e.g. "Gemini Models", "Claude and GPT models"). */
export interface AntigravityQuotaGroup {
  /** Group name from the agy CLI (e.g. "Gemini Models", "Claude and GPT models"). */
  name: string;
  /** Human-readable description listing the models in this group. */
  description: string;
  /** Quota buckets — typically "weekly" and "5h". */
  buckets: Array<{
    id: string;
    name: string;
    window: string;
    remainingFraction: number;
    resetTime: string;
  }>;
}

/** Shape of the `/usage` JSON response from `agy --print "/usage" --output-format json`. */
interface AgyUsageResponse {
  status?: string;
  command?: {
    name?: string;
    data?: {
      description?: string;
      groups?: Array<{
        name?: string;
        description?: string;
        buckets?: Array<{
          id?: string;
          name?: string;
          window?: string;
          remaining_fraction?: number;
          remainingFraction?: number;
          reset_time?: string;
          resetTime?: string;
        }>;
      }>;
    };
  };
}

/** Parse the JSON output of `agy --print "/usage" --output-format json`.
 *  Buckets without a finite remaining fraction are skipped rather than
 *  fabricated as 0% remaining. */
export function parseAntigravityUsageResponse(raw: unknown): AntigravityQuotaGroup[] | null {
  const parsed = raw as AgyUsageResponse | null | undefined;
  const groups = parsed?.command?.data?.groups;
  if (!Array.isArray(groups) || groups.length === 0) return null;
  const mapped: AntigravityQuotaGroup[] = [];
  for (const g of groups) {
    const buckets: AntigravityQuotaGroup['buckets'] = [];
    for (const b of g.buckets ?? []) {
      const fraction =
        typeof b.remaining_fraction === 'number' && Number.isFinite(b.remaining_fraction)
          ? b.remaining_fraction
          : typeof b.remainingFraction === 'number' && Number.isFinite(b.remainingFraction)
            ? b.remainingFraction
            : null;
      if (fraction === null) continue;
      buckets.push({
        id: b.id ?? '',
        name: b.name ?? '',
        window: b.window ?? '',
        remainingFraction: Math.max(0, Math.min(1, fraction)),
        resetTime: b.reset_time ?? b.resetTime ?? '',
      });
    }
    if (buckets.length === 0) continue;
    mapped.push({
      name: g.name ?? '',
      description: g.description ?? '',
      buckets,
    });
  }
  return mapped.length > 0 ? mapped : null;
}

/** Fetch quota groups from `agy --print "/usage" --output-format json`.
 *
 *  Returns the parsed quota groups, or null if the CLI is unavailable or the
 *  command fails. The caller maps models to groups and attaches the more
 *  restrictive (lower) of the weekly and 5-hour remaining fractions. */
export async function fetchAntigravityQuotaGroups(
  options: { timeoutMs?: number; home?: string } = {},
): Promise<AntigravityQuotaGroup[] | null> {
  const bin = whichBinary('agy');
  if (!bin) return null;
  // Quota is read through the CLI, so this is a spawn. Never do it without a
  // staged portable login: agy would reach for the host keychain (a macOS
  // consent prompt from a passive poll) and fall back to a browser sign-in
  // when that fails. An explicit `home` is the test seam.
  if (!hasAntigravityPortableLogin(options.home)) return null;
  // A previous probe already learned this credential set can't satisfy agy —
  // re-spawning here would re-enter the OAuth flow and block on its callback.
  if (antigravityProbeAuthBlocked(options.home)) return null;
  const timeoutMs = options.timeoutMs ?? 8_000;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: AntigravityQuotaGroup[] | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const child = spawn(bin, ['--print', '/usage', '--output-format', 'json'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: antigravityProbeEnv(options.home),
    });

    // The agy CLI can hang on network/auth prompts. Never let one stuck
    // quota probe block the whole Billing CLI-usage scan.
    const timer = setTimeout(() => {
      // SIGTERM → grace → SIGKILL; a stuck probe must not linger unreaped.
      void terminateChildProcess(child, { label: 'antigravity' });
      providerLog.debug('antigravity-quota: /usage timed out, resolving null');
      finish(null);
    }, timeoutMs);
    timer.unref?.();

    let out = '';
    let errOut = '';
    child.stdout.on('data', (c: Buffer) => {
      if (out.length < AGY_USAGE_STDOUT_CAP) out += c.toString();
    });
    child.stderr?.on('data', (c: Buffer) => {
      if (errOut.length < 4096) errOut += c.toString();
    });
    child.once('error', () => finish(null));
    child.once('exit', (code) => {
      if (
        code !== 0 &&
        /sign in|not signed in|authentication required|login required/i.test(errOut)
      ) {
        markAntigravityProbeAuthBlocked(options.home);
      }
      try {
        const mapped = parseAntigravityUsageResponse(JSON.parse(out));
        if (!mapped) {
          providerLog.debug('antigravity-quota: /usage returned no groups');
          finish(null);
          return;
        }
        providerLog.debug(
          { groups: mapped.map((g) => g.name) },
          'antigravity-quota: fetched live quota groups',
        );
        finish(mapped);
      } catch (err: unknown) {
        providerLog.debug(
          { err: err instanceof Error ? err.message : String(err) },
          'antigravity-quota: failed to parse /usage response',
        );
        finish(null);
      }
    });
  });
}

/** Build a ModelQuota from a quota group's buckets.
 *  Uses the more restrictive (lower) remaining fraction and the earlier reset
 *  time, so the UI shows the worst-case limit. */
function quotaFromGroup(group: AntigravityQuotaGroup): ModelQuota {
  const buckets = group.buckets;
  if (buckets.length === 0) {
    return { remainingFraction: 1, resetTime: 0 };
  }
  // Pick the bucket with the lowest remaining fraction — that's the binding
  // constraint the user cares about.
  const binding = buckets.reduce((min, b) =>
    b.remainingFraction < min.remainingFraction ? b : min,
  );
  return {
    remainingFraction: binding.remainingFraction,
    resetTime: binding.resetTime ? Date.parse(binding.resetTime) : 0,
  };
}

/** Fetch live per-model quota from the agy CLI's `/usage` command.
 *
 *  Returns a map of cliModelId → ModelQuota. Since quota is per-group (not
 *  per-model), every model in a group gets the same quota values. Models that
 *  don't match any known group are omitted from the map.
 *
 *  Returns null if the CLI is unavailable or the command fails. */
export async function fetchAntigravityQuota(): Promise<Map<string, ModelQuota> | null> {
  const groups = await fetchAntigravityQuotaGroups();
  if (!groups) return null;

  const groupQuotas = new Map<string, ModelQuota>();
  for (const g of groups) {
    groupQuotas.set(g.name, quotaFromGroup(g));
  }

  // We don't have the model list here — the caller (antigravity provider)
  // will map models to groups. But we can also return the group-level data
  // directly for the caller to use.
  // For backwards compatibility with the existing interface, we return a
  // map keyed by group name. The provider's mergeQuotaIntoModels function
  // maps each model to its group.
  return groupQuotas;
}
