// Claude Code subscription provider — runs the OFFICIAL `claude` CLI harness.
//
// COMPLIANCE: A Claude Pro/Max subscription OAuth token must only be used through
// Anthropic's own Claude Code product, NOT to call api.anthropic.com directly. So,
// unlike AnthropicProvider (which takes an API key and hits the SDK), this provider
// never holds or transmits the subscription token. It shells out to the locally
// installed, logged-in `claude` CLI in headless print mode (`-p --output-format
// stream-json`), which authenticates each request itself, and translates the CLI's
// NDJSON event stream into Koryphaios ProviderEvents.
//
// The CLI's own agentic tools are disabled so it behaves as a streaming text/thinking
// generator: Koryphaios remains the single owner of tool execution and permissions.

import { BRIDGE_EXECUTE_TIMEOUT_MS } from './freebuff-bridge-timeouts';
import { idleTurnTimeout } from '../runtime/user-wait';
import type { ProviderConfig, ModelDef } from '@koryphaios/shared';
import { spawn } from 'node:child_process';
import {
  readFileSync,
  realpathSync,
  statSync,
  readdirSync,
  existsSync,
  writeFileSync,
  mkdtempSync,
  rmSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { resolveCliAccountById } from './cli-accounts';
import { whichBinary } from './cli-detection';
import { getCliBridge } from './cli-bridges';
import { koryBridgeUnavailableError, resolveKoryBridgeScript } from './kory-cli-mcp-config';
import { ClaudeCodeCliBridge } from './cli-bridges';
import type { CliHookConfig } from './cli-bridge-contract';
import {
  type LifecycleCapabilities,
  type Provider,
  type ProviderEvent,
  type ProviderLifecycle,
  type ProviderMessage,
  type StreamRequest,
  type CliCommand,
} from './types';
import { detectClaudeCodeLogin } from './auth-utils';
import {
  wrapCommand,
  buildSoftJail,
  inferenceSandboxPolicy,
} from '../collaboration/sandbox-runner';
import { providerLog } from '../logger';
import { recordClaudeCodeRateLimit } from '../credit-accountant';
import { createKoryBridgeGrantLease } from './bridge-grant';
import { createCliAttachmentScope, type CliAttachmentScope } from './cli-attachments';
import {
  assertPrivateValuesAbsentFromArgv,
  createPrivateCliTextArtifact,
  spawnWithPrivateArtifactCleanup,
  writePrivatePromptToStdin,
} from './private-cli-transport';
import {
  appendPrivateDiagnostic,
  safeProviderDiagnostic,
  safeProviderFailureMessage,
} from './provider-diagnostics';
import {
  ensureManagedCliDirectory,
  healManagedCliFile,
  writeManagedCliFile,
} from './managed-cli-storage';
import { appendBoundedProviderFrames } from './bounded-provider-stream';
import { CliAssistantText } from './cli-assistant-text';
import { buildProviderCliEnv } from './cli-environment';
import { terminateChildProcess } from './terminate-child';
import { isMac, isUnix } from '../runtime/platform';
import { discardTree } from '../runtime/discard-tree';

const CLAUDE_STREAM_TIMEOUT_MS = 300_000;
function claudeIdleMs(): number {
  const raw = Number(process.env.KORY_TEST_CLAUDE_IDLE_MS ?? '');
  return Number.isFinite(raw) && raw > 0 ? raw : CLAUDE_STREAM_TIMEOUT_MS;
}

const MODELS_CACHE_TTL_MS = 5 * 60_000;

/** Map a UI reasoning level to a MAX_THINKING_TOKENS budget for the claude CLI.
 *  Legacy fallback for CLI versions without `--effort`, plus the 'none'/numeric
 *  cases the effort flag can't express. Returns null for absent/unknown levels. */
function reasoningLevelToThinkingTokens(level: string | undefined): string | null {
  if (!level) return null;
  const l = level.toLowerCase().trim();
  if (l === 'none' || l === 'off' || l === '0') return '0';
  if (l === 'minimal' || l === 'low') return '4096';
  if (l === 'medium' || l === 'on' || l === 'default') return '16384';
  if (l === 'high') return '32768';
  if (l === 'xhigh' || l === 'max') return '63999';
  // Numeric budget passthrough (e.g. '8192').
  if (/^\d+$/.test(l)) return l;
  return null;
}

// ── Dynamic reasoning-effort discovery ──────────────────────────────────────

// Modern claude CLIs expose `--effort <level>` and document the accepted values
// in their own help text ("Effort level for the current session (low, medium,
// high, xhigh, max)"). Parse them from the installed binary so the reasoning
// picker reflects exactly what THIS CLI version accepts — never a hardcoded
// list that goes stale when the CLI adds/renames tiers.
let effortLevelsPromise: Promise<string[] | null> | null = null;
let cachedEffortLevels: string[] | null = null;

function detectEffortLevels(spawnChild: typeof spawn = spawn): Promise<string[] | null> {
  if (!effortLevelsPromise) {
    effortLevelsPromise = new Promise((resolve) => {
      const claudeConfigDir = getKoryphaiosClaudeConfigDir();
      const child = spawnChild('claude', ['--help'], {
        stdio: ['ignore', 'pipe', 'ignore'],
        detached: isUnix(),
        env: buildProviderCliEnv('claude', {
          CLAUDE_CONFIG_DIR: claudeConfigDir,
          HOME: claudeConfigDir,
          USERPROFILE: claudeConfigDir,
        }),
      });
      let out = '';
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        const m = out.match(/--effort <level>[\s\S]{0,200}?\(([a-z][a-z, ]+)\)/);
        cachedEffortLevels = m
          ? m[1]
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : null;
        if (!cachedEffortLevels) {
          providerLog.debug(
            { provider: 'claude' },
            'claude CLI does not advertise --effort; falling back to MAX_THINKING_TOKENS',
          );
        }
        resolve(cachedEffortLevels);
      };
      child.stdout.on('data', (chunk: Buffer) => {
        // Cap the retained buffer — a flooding CLI must not grow it for the
        // whole probe window. Help text is a few KB.
        if (out.length < 64 * 1024) out += chunk.toString();
      });
      child.once('exit', finish);
      child.once('error', finish);
      setTimeout(() => {
        // Escalating termination: a probe child that ignores SIGTERM must not
        // linger as an unreaped process.
        void terminateChildProcess(child, { label: 'claude' });
        finish();
      }, 10_000);
    });
  }
  return effortLevelsPromise;
}

/** Map a UI reasoning level onto one of the CLI's advertised --effort values.
 *  Returns null when the level has no effort equivalent (caller falls back to
 *  the MAX_THINKING_TOKENS env var). */
const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function mapToEffort(level: string, levels: string[] | null): string | null {
  if (!levels?.length) return null;
  const l = level.toLowerCase().trim();
  if (levels.includes(l)) return l;
  const synonyms: Record<string, string> = { minimal: 'low', default: 'medium', on: 'medium' };
  const mapped = synonyms[l];
  if (mapped && levels.includes(mapped)) return mapped;
  // Clamp to the nearest supported tier instead of giving up — otherwise a
  // request for e.g. xhigh on a low/medium/high model silently ran at the
  // model's DEFAULT effort (the env-var fallback is ignored by newer CLIs).
  const want = EFFORT_ORDER.indexOf(l);
  if (want === -1) return null;
  const supported = levels
    .map((lv) => EFFORT_ORDER.indexOf(lv))
    .filter((i) => i !== -1)
    .sort((a, b) => a - b);
  if (!supported.length) return null;
  // Highest supported tier at or below the request; else the lowest above it.
  const below = supported.filter((i) => i <= want);
  const pick = below.length ? below[below.length - 1] : supported[0];
  return EFFORT_ORDER[pick];
}

// ── Per-model capability catalog, extracted from the CLI's own binary ───────

// The claude binary embeds its real model catalog: entries like
//   {id:"claude-haiku-4-5",family:"haiku",display_name:"Haiku 4.5",...,
//    capabilities:["effort","max_effort","xhigh_effort","adaptive_thinking",...],
//    default_effort:"high",...}
// The `effort` capability gates the low/medium/high tiers; `xhigh_effort` and
// `max_effort` add their tiers. Haiku 4.5 has NO effort capability at all — the
// CLI accepts --effort for it without a warning but ignores it, so probing flag
// acceptance is NOT sufficient. This catalog is the same data the CLI's own
// /model picker uses, so parsing it is the only accurate per-model source.
interface CliCatalogEntry {
  id: string;
  displayName: string;
  capabilities: string[];
  defaultEffort?: string;
  /** Documented context window from the catalog's context:{window:N} field. */
  contextWindow?: number;
}

let cachedCatalog: Map<string, CliCatalogEntry> | null = null;
let cachedCatalogKey = '';

/** Locate the actual claude executable (the big bundled binary, not a shim). */
function findClaudeBinaries(): string[] {
  const found = whichBinary('claude');
  if (!found) return [];
  const candidates: string[] = [];
  try {
    const real = realpathSync(found);
    candidates.push(real);
    // npm installs resolve to <pkg>/bin/claude.exe (a small copied-over native
    // binary) with the real platform binary in a sibling platform package —
    // scan those too in case the bin stub is a JS wrapper.
    const pkgRoot = dirname(dirname(real));
    const platformDir = join(pkgRoot, 'node_modules', '@anthropic-ai');
    if (existsSync(platformDir)) {
      for (const entry of readdirSync(platformDir)) {
        if (!entry.startsWith('claude-code-')) continue;
        const bin = join(platformDir, entry, 'claude');
        if (existsSync(bin)) candidates.push(bin);
      }
    }
  } catch (err: unknown) {
    providerLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'claude-code: failed to scan platform dir for additional CLI binaries',
    );
    candidates.push(found);
  }
  return candidates;
}

function parseCatalogFromBuffer(buf: Buffer): Map<string, CliCatalogEntry> {
  const catalog = new Map<string, CliCatalogEntry>();
  const marker = Buffer.from('{id:"claude-');
  let pos = 0;
  for (;;) {
    pos = buf.indexOf(marker, pos);
    if (pos === -1) break;
    // Entries are well under 1.6KB of minified JS; cut at the next entry start.
    const chunk = buf.subarray(pos, pos + 1600).toString('latin1');
    pos += marker.length;
    const next = chunk.indexOf('{id:"claude-', 12);
    const entry = next > 0 ? chunk.slice(0, next) : chunk;
    const head = entry.match(/^\{id:"(claude-[a-z0-9.-]+)",family:"[a-z]+",display_name:"([^"]+)"/);
    if (!head) continue;
    const caps = entry.match(/capabilities:\[([^\]]*)\]/);
    const de = entry.match(/default_effort:"([a-z]+)"/);
    // The catalog minifies numbers to scientific notation (window:1e6) — a
    // plain \d+ match truncated that to "1" and broke context detection for
    // every non-haiku model.
    const ctx = entry.match(/context:\{window:(\d+(?:\.\d+)?(?:e\d+)?)/);
    const capabilities = caps
      ? caps[1]
          .split(',')
          .map((c) => c.trim().replace(/^"|"$/g, ''))
          .filter(Boolean)
      : [];
    if (!catalog.has(head[1])) {
      catalog.set(head[1], {
        id: head[1],
        displayName: head[2],
        capabilities,
        defaultEffort: de?.[1],
        ...(ctx ? { contextWindow: Number(ctx[1]) } : {}),
      });
    }
  }
  return catalog;
}

/** Parse the model catalog out of the installed CLI binary. Cached per
 *  binary path+mtime so a CLI update transparently re-extracts. The binary is
 *  multi-megabyte, so the read is async — a synchronous readFileSync of the
 *  whole binary on the catalog-refresh chain blocked the event loop. */
async function getCliModelCatalog(): Promise<Map<string, CliCatalogEntry> | null> {
  for (const path of findClaudeBinaries()) {
    try {
      const stat = statSync(path);
      if (stat.size < 1_000_000) continue; // shims/wrappers can't hold the catalog
      const key = `${path}:${stat.mtimeMs}:${stat.size}`;
      if (cachedCatalog && cachedCatalogKey === key) return cachedCatalog;
      const catalog = parseCatalogFromBuffer(await readFile(path));
      if (catalog.size > 0) {
        cachedCatalog = catalog;
        cachedCatalogKey = key;
        providerLog.info(
          { provider: 'claude', models: catalog.size, binary: path },
          'Extracted model catalog from claude CLI binary',
        );
        return catalog;
      }
    } catch (err: unknown) {
      /* try next candidate */
      providerLog.debug(
        { err: err instanceof Error ? err.message : String(err), path },
        'claude-code: failed to extract model catalog from CLI binary, trying next candidate',
      );
    }
  }
  return null;
}

/** Convert a catalog entry's capability flags to selectable effort tiers.
 *  Empty array = the model has no effort control (e.g. Haiku 4.5). */
function capabilitiesToLevels(caps: string[]): string[] {
  if (!caps.includes('effort')) return [];
  const levels = ['low', 'medium', 'high'];
  if (caps.includes('xhigh_effort')) levels.push('xhigh');
  if (caps.includes('max_effort')) levels.push('max');
  return levels;
}

/** Look up the catalog entry for a real model ID (handles date suffixes like
 *  claude-haiku-4-5-20251001 and the [1m] long-context marker). */
function catalogEntryFor(
  realId: string | undefined,
  catalog: Map<string, CliCatalogEntry> | null,
): CliCatalogEntry | null {
  if (!realId || !catalog) return null;
  const bare = realId.replace(/\[1m\]$/i, '');
  const exact = catalog.get(bare);
  if (exact) return exact;
  // Longest catalog id that prefixes the real id (strips -YYYYMMDD suffixes).
  let best: CliCatalogEntry | null = null;
  for (const entry of catalog.values()) {
    if (bare.startsWith(entry.id) && (!best || entry.id.length > best.id.length)) best = entry;
  }
  return best;
}

// ── Dynamic alias → real model ID discovery ────────────────────────────────

// Module-level cache shared across all provider instances.
let cachedModels: ModelDef[] | null = null;
let cachedModelsAt = 0;
let refreshInProgress = false;
let refreshPromise: Promise<void> | null = null;

/** Reset the module-level model cache. Test-only — prevents state leakage
 *  between test files that trigger refreshModelsInBackground(). */
export function __resetClaudeCodeModelCacheForTesting(): void {
  cachedModels = null;
  cachedModelsAt = 0;
  refreshInProgress = false;
  refreshPromise = null;
}

/** One row of the CLI's own `/model` picker. */
interface CliModelOption {
  value: string;
  resolvedModel?: string;
  supportedEffortLevels?: string[];
  /** Older models the CLI tucks behind "more". */
  overflow?: boolean;
}

/**
 * Ask the installed CLI which models this account can pick: the stream-json
 * `initialize` control request answers from the CLI itself. No prompt is sent,
 * so it costs no tokens. Null when the CLI does not answer.
 */
function probeCliModels(spawnChild: typeof spawn = spawn): Promise<CliModelOption[] | null> {
  return new Promise((resolve) => {
    const userLogin = usesUserClaudeLogin();
    const child = spawnChild(
      'claude',
      [
        '-p',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
        '--strict-mcp-config',
        ...(userLogin ? CLAUDE_USER_LOGIN_ARGS : []),
      ],
      {
        // Outside any project, so no workspace settings take part.
        cwd: tmpdir(),
        stdio: ['pipe', 'pipe', 'ignore'],
        detached: isUnix(),
        env: buildClaudeCliEnv(getKoryphaiosClaudeConfigDir(), userLogin),
      },
    );

    let buf = '';
    let settled = false;
    const done = (models: CliModelOption[] | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void terminateChildProcess(child, { label: 'claude' });
      resolve(models);
    };
    const timer = setTimeout(() => done(null), 15_000);

    child.stdout?.on('data', (chunk: Buffer) => {
      let bounded: { frames: string[]; remainder: string };
      try {
        bounded = appendBoundedProviderFrames(buf, chunk.toString());
      } catch {
        done(null);
        return;
      }
      buf = bounded.remainder;
      for (const line of bounded.frames) {
        try {
          const d = JSON.parse(line.trim()) as {
            type?: string;
            response?: { response?: { models?: unknown } };
          };
          if (d.type !== 'control_response') continue;
          const models = d.response?.response?.models;
          done(
            Array.isArray(models)
              ? models.filter((m): m is CliModelOption => typeof m?.value === 'string')
              : null,
          );
          return;
        } catch {
          /* skip non-JSON */
        }
      }
    });
    child.once('exit', () => done(null));
    child.once('error', () => done(null));
    child.stdin?.on('error', () => done(null));
    child.stdin?.write(
      `${JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } })}\n`,
    );
  });
}

/** Convert a real model ID to a human display name.
 *  claude-opus-4-8           → "Claude Opus 4.8"
 *  claude-haiku-4-5-20251001 → "Claude Haiku 4.5"
 *  claude-fable-5            → "Claude Fable 5"
 *  claude-fable-5[1m]        → "Claude Fable 5 (1M)"
 */
function realIdToName(id: string): string {
  const oneM = /\[1m\]$/i.test(id);
  const bare = id.replace(/\[1m\]$/i, '');
  const suffix = oneM ? ' (1M)' : '';
  // family + two-part version, optional date suffix
  const m = bare.match(/^claude-([a-z]+)-(\d+)-(\d+)/);
  if (m) {
    const family = m[1].charAt(0).toUpperCase() + m[1].slice(1);
    return `Claude ${family} ${m[2]}.${m[3]}${suffix}`;
  }
  // family + single version (e.g. claude-fable-5)
  const s = bare.match(/^claude-([a-z]+)-(\d+)$/);
  if (s) {
    const family = s[1].charAt(0).toUpperCase() + s[1].slice(1);
    return `Claude ${family} ${s[2]}${suffix}`;
  }
  return id;
}

/** `value` is exactly what the CLI takes for `--model`, `[1m]` suffix included. */
function cliModelDef(value: string, name: string): ModelDef {
  const oneM = /\[1m\]$/i.test(value);
  return {
    id: `claude-code-${value.replace(/[^a-z0-9]+/gi, '-').replace(/-+$/, '')}`,
    name,
    provider: 'claude' as const,
    apiModelId: value,
    realModelId: value.replace(/\[1m\]$/i, ''),
    contextWindow: oneM ? 1_000_000 : 0,
    contextVerified: oneM,
    maxOutputTokens: 0,
    costPerMInputTokens: 0,
    costPerMOutputTokens: 0,
    supportsAttachments: true,
    supportsStreaming: true,
    tier: 'flagship' as const,
  };
}

/** Server-driven extra models from the CLI's own on-disk cache (~/.claude.json
 *  `additionalModelOptionsCache`) — this is where the CLI stores models pushed
 *  to it beyond the built-in aliases, e.g. `claude-fable-5[1m]` (1M context).
 *  Reading it means new models appear here the moment the CLI learns about
 *  them, with no Koryphaios release needed. */
function readCliExtraModels(): ModelDef[] {
  try {
    const raw = readFileSync(join(homedir(), '.claude.json'), 'utf8');
    const parsed = JSON.parse(raw) as {
      additionalModelOptionsCache?: Array<{ value?: unknown; label?: unknown }>;
    };
    const opts = parsed.additionalModelOptionsCache;
    if (!Array.isArray(opts)) return [];
    return opts
      .filter(
        (o): o is { value: string; label?: unknown } =>
          typeof o?.value === 'string' && o.value.startsWith('claude-'),
      )
      .map((o) =>
        cliModelDef(
          o.value,
          typeof o.label === 'string' && o.label.trim() ? o.label.trim() : o.value,
        ),
      );
  } catch (err: unknown) {
    providerLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'claude-code: failed to read CLI extra models',
    );
    return [];
  }
}

function refreshModelsInBackground(spawnChild: typeof spawn = spawn): Promise<void> {
  if (refreshInProgress) return refreshPromise ?? Promise.resolve();
  refreshInProgress = true;

  refreshPromise = Promise.all([detectEffortLevels(spawnChild), probeCliModels(spawnChild)])
    .then(async ([effortLevels, options]) => {
      const bare = (id: string) => id.replace(/\[1m\]$/i, '');
      // `default` repeats one of the named rows.
      const listed: ModelDef[] = (options ?? [])
        .filter((o) => o.value !== 'default' && !o.overflow)
        .map((o) => {
          const realId = o.resolvedModel ?? o.value;
          return {
            ...cliModelDef(realId, realIdToName(realId)),
            ...(o.supportedEffortLevels ? { reasoningLevels: o.supportedEffortLevels } : {}),
          };
        });
      // Server-driven extras from the CLI's own cache, minus any already listed.
      const extras = readCliExtraModels().filter(
        (x) => !listed.some((m) => bare(m.apiModelId ?? '') === x.realModelId),
      );
      // A silent CLI must not replace a good list with a partial one.
      if (!options && cachedModels?.length) {
        cachedModelsAt = Date.now();
        return;
      }
      // Per-model reasoning tiers from the catalog embedded in the CLI binary —
      // the CLI silently ACCEPTS --effort for models that don't support it
      // (e.g. Haiku 4.5), so the catalog's capability flags are the only
      // accurate source. [] = the picker shows no effort control.
      const catalog = await getCliModelCatalog();
      const models: ModelDef[] = [...listed, ...extras].map((m) => {
        const entry = catalogEntryFor(m.realModelId ?? m.apiModelId, catalog);
        if (entry) {
          const levels = (m.reasoningLevels ?? capabilitiesToLevels(entry.capabilities)).filter(
            (l) => !effortLevels || effortLevels.includes(l),
          );
          // Context window from the CLI's own catalog is live-verified truth.
          // [1m]-suffixed variants keep their 1M window from readCliExtraModels.
          const oneM = /\[1m\]$/i.test(m.apiModelId ?? '');
          const ctx =
            !oneM && entry.contextWindow && entry.contextWindow > 0
              ? { contextWindow: entry.contextWindow, contextVerified: true }
              : {};
          return { ...m, reasoningLevels: levels, ...ctx };
        }
        // No catalog (binary not readable): fall back to the CLI's global
        // --effort enum rather than nothing.
        return effortLevels?.length ? { ...m, reasoningLevels: effortLevels } : m;
      });
      cachedModels = models;
      cachedModelsAt = Date.now();
      providerLog.debug(
        { provider: 'claude', models: models.map((m) => m.name) },
        'Claude Code model names refreshed',
      );
    })
    .catch((err) => {
      providerLog.warn({ provider: 'claude', err }, 'Claude Code alias probe failed');
    })
    .finally(() => {
      refreshInProgress = false;
      refreshPromise = null;
    });
  return refreshPromise;
}

// Claude Code runs as a FULL AGENT here: it executes its OWN tools (Write/Edit/Bash/…) in
// the project directory, and we parse its stream to surface progress, tool activity, and
// file edits (the live diff preview). We pre-approve the standard toolset so a headless
// `-p` run never blocks on an interactive permission prompt.
const ALLOWED_TOOLS = [
  'Read',
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  'Bash',
  'Glob',
  'Grep',
  'LS',
  'TodoWrite',
  'WebFetch',
  'WebSearch',
].join(',');

// Hard-block the CLI's native delegation/orchestration tools. Sub-agents are
// Koryphaios's job (manager → workers → critic); if the CLI spawned its own
// Task/Agent sub-agents they'd bypass routing, the critic gate, and the UI.
// (--allowedTools only pre-approves — it does not block unlisted tools.)
const DISALLOWED_TOOLS = ['Task', 'Agent'].join(',');

// Appended to every system prompt so the model routes delegation through
// Koryphaios instead of trying its (blocked) native sub-agent tools.

// ── Session isolation ─────────────────────────────────────────────────────
// Koryphaios's headless `claude` runs must NOT commingle with the user's own
// interactive `claude` sessions. Claude Code writes session transcripts to
// $CLAUDE_CONFIG_DIR/projects/<cwd>/*.jsonl (default ~/.claude). We point it at
// a Koryphaios-owned dir so our runs never appear in the user's `claude
// --resume` list (and theirs never appear in ours), while symlinking the auth
// files so the shared subscription login still works.
let cachedClaudeConfigDir: string | null = null;
/**
 * Build the per-turn `--settings` payload carrying Koryphaios's lifecycle hooks.
 *
 * Claude Code reads hooks from the `hooks` key of a settings file, and
 * `--settings <json>` layers one over the config hierarchy for a single run.
 * It is the only lever that works here: the managed home's `settings.json` is
 * Koryphaios-owned (see `getKoryphaiosClaudeConfigDir`), so writing hooks into
 * it would apply them to every managed turn instead of this one. A sibling
 * `hooks.json` is not read by Claude Code at all.
 *
 * Returns null when there is nothing to inject, so the flag is omitted entirely
 * rather than passed as an empty object.
 */
export function buildClaudePerTurnSettings(
  hooks: CliHookConfig[] | null | undefined,
  serialize: (hooks: CliHookConfig[]) => string,
): string | null {
  if (!hooks || hooks.length === 0) return null;
  return JSON.stringify({ hooks: JSON.parse(serialize(hooks)) });
}

/** The only user files shared into the managed home: sign-in material. */
const MANAGED_CLAUDE_CREDENTIAL_FILES = ['.credentials.json'] as const;

/**
 * Transport/auth keys carried over from the user's `~/.claude/settings.json`.
 *
 * A managed turn must authenticate the way the user's own `claude` does — that
 * is the whole reason `.credentials.json` is linked in — and that includes a
 * gateway base URL or a Bedrock/Vertex switch configured through settings
 * `env`. Nothing else is carried: the user's `hooks`, `statusLine`, `agent`,
 * `model`, `permissions` and plugin/skill settings belong to their interactive
 * sessions and must never run inside a Koryphaios turn.
 */
const MANAGED_CLAUDE_SETTINGS_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
] as const;

/** Non-secret login helpers a subscription/Bedrock user may have configured. */
const MANAGED_CLAUDE_SETTINGS_AUTH_KEYS = [
  'apiKeyHelper',
  'awsAuthRefresh',
  'awsCredentialExport',
  'forceLoginMethod',
  'forceLoginOrgUUID',
] as const;

/**
 * Reduce the user's Claude Code settings to the auth/transport subset a
 * managed turn may inherit. Exported because this is the contract that keeps a
 * user hook from running inside (and stalling) every Koryphaios turn.
 */
export function buildManagedClaudeSettings(userSettings: unknown): Record<string, unknown> {
  const managed: Record<string, unknown> = {};
  if (!userSettings || typeof userSettings !== 'object' || Array.isArray(userSettings)) {
    return managed;
  }
  const source = userSettings as Record<string, unknown>;
  const env = source.env;
  if (env && typeof env === 'object' && !Array.isArray(env)) {
    const carried: Record<string, string> = {};
    for (const key of MANAGED_CLAUDE_SETTINGS_ENV_KEYS) {
      const value = (env as Record<string, unknown>)[key];
      if (typeof value === 'string' && value.trim()) carried[key] = value;
    }
    if (Object.keys(carried).length > 0) managed.env = carried;
  }
  for (const key of MANAGED_CLAUDE_SETTINGS_AUTH_KEYS) {
    const value = source[key];
    if (typeof value === 'string' && value.trim()) managed[key] = value;
  }
  return managed;
}

function readUserClaudeSettings(realHome: string): unknown {
  try {
    const raw = readFileSync(join(realHome, 'settings.json'), 'utf-8');
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/** Keeps the user's personalization out of a turn that uses their config dir. */
const CLAUDE_USER_LOGIN_ARGS = ['--setting-sources', 'project,local', '--no-session-persistence'];

/**
 * Whether a managed `claude` must run against the user's own config directory.
 *
 * macOS keeps the subscription login in a Keychain item tied to the config
 * directory, so a private `CLAUDE_CONFIG_DIR` is signed out and there is no
 * credential file to link. The turn is then isolated by CLI flags instead. A
 * login that does travel (credential file, env token, settings auth) keeps the
 * private home.
 */
export function usesUserClaudeLogin(
  homeDir: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!isMac()) return false;
  const envAuth = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'];
  if (envAuth.some((key) => env[key]?.trim())) return false;
  const realHome = join(homeDir, '.claude');
  if (existsSync(join(realHome, '.credentials.json'))) return false;
  return Object.keys(buildManagedClaudeSettings(readUserClaudeSettings(realHome))).length === 0;
}

export function buildClaudeCliEnv(configDir: string, userLogin: boolean): NodeJS.ProcessEnv {
  if (!userLogin) {
    return buildProviderCliEnv('claude', {
      CLAUDE_CONFIG_DIR: configDir,
      HOME: configDir,
      USERPROFILE: configDir,
    });
  }
  const env = buildProviderCliEnv('claude', { HOME: homedir(), USERPROFILE: homedir() });
  // The Keychain item is filed under the account name: without USER the CLI
  // reports "Not logged in". Set after the allowlisted build, which refuses it.
  env.USER = process.env.USER || process.env.LOGNAME || userInfo().username;
  return env;
}

export function getKoryphaiosClaudeConfigDir(homeDir: string = homedir()): string {
  const dir = join(homeDir, '.koryphaios', 'claude-home');
  if (cachedClaudeConfigDir === dir) return dir;
  const storage = { root: join(homeDir, '.koryphaios') };
  try {
    const { symlinkSync, lstatSync } = require('node:fs') as typeof import('node:fs');
    ensureManagedCliDirectory(dir, storage);
    // Share sign-in material with the user's real ~/.claude — isolation is
    // about SESSIONS and personalization, not credentials.
    const realHome = join(homeDir, '.claude');
    for (const file of MANAGED_CLAUDE_CREDENTIAL_FILES) {
      const src = join(realHome, file);
      const dst = join(dir, file);
      if (!existsSync(src)) continue;
      try {
        // Refresh the link each boot in case the real path changed.
        try {
          if (lstatSync(dst)) rmSync(dst, { force: true });
        } catch {
          /* no existing link */
          providerLog.debug({ file }, 'claude-code: no existing symlink to remove');
        }
        symlinkSync(src, dst);
      } catch {
        /* symlink unsupported/exists — best effort */
        providerLog.debug({ file }, 'claude-code: symlink unsupported or exists — best effort');
      }
    }
    // `settings.json` is KORYPHAIOS-OWNED, never a link to the user's file. A
    // symlink made every managed turn run the user's own Claude Code hooks,
    // status line, agent and model defaults: one personal `UserPromptSubmit`
    // hook measured 32 s of pure latency added to each turn, before the model
    // was asked anything. Carry only the auth/transport subset forward.
    const settingsPath = join(dir, 'settings.json');
    if (lstatSync(settingsPath, { throwIfNoEntry: false })?.isSymbolicLink()) {
      rmSync(settingsPath, { force: true });
      providerLog.info(
        { provider: 'claude' },
        'Claude Code: replaced the inherited ~/.claude/settings.json link with a managed file',
      );
    }
    const managedSettings = JSON.stringify(
      buildManagedClaudeSettings(readUserClaudeSettings(realHome)),
      null,
      2,
    );
    let existingSettings: string | null = null;
    try {
      existingSettings = readFileSync(settingsPath, 'utf-8');
    } catch {
      existingSettings = null;
    }
    if (existingSettings !== managedSettings) {
      writeManagedCliFile(settingsPath, managedSettings, {}, storage);
    }
  } catch {
    providerLog.warn({}, 'claude-code: failed to build private isolated config directory');
    throw new Error('Unable to create a private managed Claude Code home');
  }
  cachedClaudeConfigDir = dir;
  return dir;
}

const HARNESS_SYSTEM_NOTE =
  'You are running inside the Koryphaios orchestrator. Never spawn native sub-agents or ' +
  'delegate with native Task/Agent tools (they are disabled). To delegate or parallelize ' +
  "work, use Koryphaios's kory__delegate_to_worker MCP tool when your role exposes it; " +
  'otherwise return the need to the manager.';

interface ClaudeToolUseBlock {
  type: string; // 'text' | 'tool_use' | 'tool_result'
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  // tool_result blocks (in user messages)
  tool_use_id?: string;
  is_error?: boolean;
  content?: string | Array<{ type?: string; text?: string }>;
}

interface ClaudeStreamEnvelope {
  type: string;
  subtype?: string;
  uuid?: string;
  parent_tool_use_id?: string | null;
  // system/init payload
  model?: string;
  slash_commands?: string[];
  // stream_event payloads carry the raw Anthropic SSE event
  event?: {
    type: string;
    index?: number;
    delta?: { type?: string; text?: string; thinking?: string };
    content_block?: { type?: string; thinking?: string; text?: string };
    message?: { model?: string; usage?: ClaudeUsage };
  };
  // assistant/user payloads carry a full message with content blocks (tool_use/tool_result)
  message?: string | { model?: string; content?: ClaudeToolUseBlock[]; usage?: ClaudeUsage };
  // result payloads
  is_error?: boolean;
  result?: string;
  stop_reason?: string;
  usage?: ClaudeUsage;
  total_cost_usd?: number;
  // error payloads
  error?: string | { message?: string };
  // rate_limit_event payloads
  rate_limit_info?: ClaudeRateLimitInfo;
}

/** Claude can report a dated snapshot for an alias and omit the [1m]
 *  context marker. Compare only identifiers with a known family/version
 *  structure, never custom endpoints' opaque IDs or synthetic messages. */
function claudeModelIdentity(value: unknown) {
  if (typeof value !== 'string') return;
  const id = value.toLowerCase().replace(/\[1m\]$/, '');
  if (/^(opus|sonnet|haiku)$/.test(id)) return { family: id };
  const match = /^claude-([a-z]+)-(\d{1,3}(?:-\d{1,3})?)(?:-(\d{8}))?$/.exec(id);
  if (match) return { family: match[1], version: match[2], date: match[3] };
}

function claudeRootModel(envelope: ClaudeStreamEnvelope) {
  if (envelope.parent_tool_use_id) return;
  if (envelope.type === 'system' && envelope.subtype === 'init')
    return claudeModelIdentity(envelope.model);
  if (envelope.type === 'stream_event' && envelope.event?.type === 'message_start')
    return claudeModelIdentity(envelope.event.message?.model);
  if (envelope.type === 'assistant' && typeof envelope.message === 'object')
    return claudeModelIdentity(envelope.message?.model);
}

interface ClaudeUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

interface ClaudeRateLimitInfo {
  status?: string;
  resetsAt?: number;
  rateLimitType?: string;
  overageStatus?: string;
}

// Known built-in claude CLI command descriptions.
// Commands not in this map are shown as "custom" (skills/plugins).
const CLAUDE_BUILTIN_COMMANDS: Record<string, string> = {
  compact: 'Compress conversation history to save context window space',
  clear: 'Clear conversation history and start fresh',
  cost: 'Show token usage and cost for this session',
  memory: "View or edit Claude's memory files",
  doctor: 'Check Claude Code installation health',
  help: 'Show available commands and usage help',
  init: 'Initialize Claude Code in this project (create CLAUDE.md)',
  model: 'Switch AI model for this session',
  permissions: 'View or update tool permissions',
  review: 'Request a code review of recent changes',
  status: 'Show current session status and configuration',
  config: 'View or modify Claude Code configuration',
  context: "Show what's in the current context window",
  login: 'Login to Claude Code',
  logout: 'Logout from Claude Code',
  resume: 'Resume a previous conversation session',
  vim: 'Enter vim keybinding mode',
  'add-dir': 'Add a directory to the current context',
  bug: 'Report a bug to Anthropic',
  'release-notes': 'View Claude Code release notes',
  'pr-comments': 'Fetch and display GitHub PR comments',
  'terminal-setup': 'Install Claude Code terminal integration',
  mcp: 'Manage MCP server connections',
  'run-mcp': 'Run an MCP tool directly',
};

function buildCliCommands(names: string[]): CliCommand[] {
  return names.map((name) => {
    const isBuiltin = name in CLAUDE_BUILTIN_COMMANDS;
    const category: CliCommand['category'] = isBuiltin ? 'builtin' : 'skill';
    return {
      name,
      description: CLAUDE_BUILTIN_COMMANDS[name],
      category,
    };
  });
}

export class ClaudeCodeProvider implements Provider {
  readonly imageInputTransport = 'file' as const;
  readonly name = 'claude' as const;
  nativeResearchCapability = () => 'isolated-cli' as const;
  /**
   * Lifecycle evidence (verified against this file):
   * - interrupt: false. `onAbort` (~line 1079) SIGTERMs the child, but the generator
   *   returns without a status when `request.signal?.aborted` (~line 1183). No
   *   interrupted status is reported.
   * - resume / resumeAfterRestart: false. The argv (~line 890-950) has no `--resume`,
   *   `--continue` or `--session-id`, and the `system/init` envelope (~line 393) is read
   *   only for `model`. Its `session_id` is never captured. The `resume` string at
   *   ~line 714 is a slash-palette description, not a resume path.
   * - steerInFlight: false. The prompt is written once to stdin (~line 1109), and the
   *   CLI runs in `-p` print mode.
   * - rollback / fork: false. The prompt is rebuilt from messages each call (`buildPrompt`,
   *   ~line 1392), but this adapter does not declare supportsFreshConversation, so that is
   *   not claimed here.
   * - terminalStatusQuality: weak. A `result` envelope yields a definitive `complete`
   *   (~line 1280), but when the process exits 0 without one, `complete` is still emitted
   *   (~line 1197).
   * - resumeHandle: null. No session id is stored.
   */
  readonly lifecycle: ProviderLifecycle = {
    capabilities: (): LifecycleCapabilities => ({
      version: 1,
      interrupt: false,
      resume: false,
      resumeAfterRestart: false,
      steerInFlight: false,
      rollback: false,
      fork: false,
      terminalStatusQuality: 'weak',
    }),
    resumeHandle: () => null,
  };

  // spawnChild is the process seam: production uses node's spawn; replay tests
  // inject a recorded-transcript process (see providers/replay/).
  constructor(
    readonly config: ProviderConfig,
    private readonly spawnChild: typeof spawn = spawn,
  ) {}

  isAvailable(): boolean {
    if (this.config.disabled) return false;
    const available = !!this.config.authToken || detectClaudeCodeLogin();
    if (available && Date.now() - cachedModelsAt > MODELS_CACHE_TTL_MS) {
      refreshModelsInBackground(this.spawnChild);
    }
    return available;
  }

  // Static fallback command list for the "/" palette.
  // The dynamic list (which includes installed skills/plugins) is emitted via stream events
  // when the claude CLI sends its system/init event at session start.
  getCliCommands(): CliCommand[] {
    return Object.entries(CLAUDE_BUILTIN_COMMANDS).map(([name, description]) => ({
      name,
      description,
      category: 'builtin' as const,
    }));
  }

  listModels(): ModelDef[] {
    if (cachedModels && Date.now() - cachedModelsAt < MODELS_CACHE_TTL_MS) {
      return cachedModels;
    }
    refreshModelsInBackground(this.spawnChild);
    if (cachedModels) return cachedModels;
    return [];
  }

  /** Await the installed Claude CLI's live alias/capability discovery. */
  refreshModels(forceRefresh = false): Promise<void> {
    if (forceRefresh) {
      cachedModels = null;
      cachedModelsAt = 0;
    }
    return refreshModelsInBackground(this.spawnChild);
  }

  private resolveCliModel(modelId: string): string | undefined {
    const model = this.listModels().find((m) => m.id === modelId || m.apiModelId === modelId);
    if (model?.apiModelId) return model.apiModelId;
    // A picker handle is never a valid argument to the CLI on its own.
    if (modelId.startsWith('claude-code-')) return undefined;
    // Accept bare aliases / full ids passed through directly.
    if (/^(opus|sonnet|haiku)\b/i.test(modelId) || /^claude-/i.test(modelId)) return modelId;
    return undefined;
  }

  async *streamResponse(request: StreamRequest): AsyncGenerator<ProviderEvent> {
    const researchOnly = request.capabilityProfile === 'research-only';
    // A resumed chat may be the first request after restarting the backend.
    if (
      request.model.startsWith('claude-code-') &&
      (!cachedModels || Date.now() - cachedModelsAt >= MODELS_CACHE_TTL_MS)
    ) {
      await this.refreshModels();
      if (request.signal?.aborted) return;
    }
    const cliModel = this.resolveCliModel(request.model);
    if (!cliModel) {
      yield {
        type: 'error',
        error: `Claude Code model "${request.model}" is unavailable for this account. Refresh models or choose another model.`,
      };
      return;
    }
    const selected = claudeModelIdentity(cliModel);
    const attachmentScope = createCliAttachmentScope(request.sessionId);
    const prompt = buildPrompt(request.messages, attachmentScope);

    if (!prompt.trim()) {
      attachmentScope.cleanup();
      yield { type: 'error', error: 'Claude Code: empty prompt' };
      return;
    }

    // Host-imposed sandbox for a REMOTE guest turn. Absent for local runs =
    // full access. Tool gating here is the cross-platform floor; the OS jail
    // (bubblewrap, applied at spawn below) is the real containment. Note
    // --allowedTools only pre-approves; --disallowedTools hard-blocks.
    // The ClaudeCodeCliBridge translates the Kory SandboxPolicy + role into
    // the CLI's tool-name allow/deny lists (Phase 1 deep-integration).
    const sandbox = request.sandbox;
    const claudeBridge = getCliBridge('claude') as ClaudeCodeCliBridge | null;
    const bridgeGrantLease =
      !researchOnly && request.sessionId
        ? createKoryBridgeGrantLease(request.sessionId, request.harnessRole ?? 'manager')
        : undefined;
    const bridgeCtx = {
      provider: 'claude' as const,
      role: request.harnessRole ?? 'manager',
      sandbox,
      workingDirectory: request.workingDirectory?.trim() || process.cwd(),
      sessionId: request.sessionId,
      systemPrompt: request.systemPrompt ?? '',
      tools: request.tools ?? [],
      bridgeGrantLease,
    };
    const bridgeScopes = claudeBridge?.buildPermissionScopes(bridgeCtx);
    const bridgeConfig = claudeBridge?.buildAgentConfig(bridgeCtx);
    const disallowed = researchOnly
      ? ['Bash', 'Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'Task', 'Agent']
      : (bridgeScopes?.deny ??
        (() => {
          // Fallback to the inline computation if the bridge isn't available.
          const d = ['Task', 'Agent', 'AskUserQuestion'];
          if (sandbox && !sandbox.allowEdits) d.push('Edit', 'Write', 'MultiEdit', 'NotebookEdit');
          if (sandbox && !sandbox.allowShell) d.push('Bash');
          if (sandbox && !sandbox.allowWebSearch) d.push('WebFetch', 'WebSearch');
          return d;
        })());
    const allowedTools = researchOnly
      ? 'WebSearch,WebFetch'
      : (bridgeScopes?.allow?.join(',') ?? ALLOWED_TOOLS);

    const researchRoot = researchOnly
      ? mkdtempSync(join(tmpdir(), 'kory-web-research-claude-'))
      : null;
    const args = [
      '-p',
      '--output-format',
      'stream-json',
      '--include-partial-messages',
      '--verbose',
      '--model',
      cliModel,
      // Agentic, non-interactive: Kory is the permission authority, so bypass
      // the CLI's own approval layer entirely — --disallowedTools still hides
      // native tools from the model and --allowedTools pre-approves the kory
      // set. Any residual prompt would hang a headless turn.
      '--permission-mode',
      'bypassPermissions',
      '--allowedTools',
      allowedTools,
      '--disallowedTools',
      disallowed.join(','),
    ];
    if (researchOnly) {
      // --allowedTools only controls approval. --tools controls visibility and
      // therefore prevents newly added native tools becoming a future escape.
      args.push('--tools', 'WebSearch,WebFetch');
      const emptyMcp = join(researchRoot!, 'mcp.json');
      writeFileSync(emptyMcp, JSON.stringify({ mcpServers: {} }), { mode: 0o600 });
      args.push('--strict-mcp-config', '--mcp-config', emptyMcp);
    }
    // Run in the project directory so the CLI edits the real files (falls back to cwd).
    const cwd = researchRoot ?? (request.workingDirectory?.trim() || process.cwd());
    // Reasoning: prefer the CLI's native --effort flag, clamped to the levels
    // THIS model supports (from the binary catalog — the CLI silently accepts
    // --effort on models that ignore it, so acceptance can't be trusted). Fall
    // back to the MAX_THINKING_TOKENS env var for levels the flag can't express
    // ('none', numeric budgets) or for older CLIs without --effort.
    // Isolate Koryphaios's claude sessions from the user's interactive ones.
    const effectiveAccountId = request.accountId ?? this.config.activeAccountId;
    const selectedAccount = resolveCliAccountById('claude', effectiveAccountId);
    const usesIsolatedAccount =
      selectedAccount !== null && selectedAccount.configDir !== join(homedir(), '.claude');
    const claudeConfigDir = usesIsolatedAccount
      ? selectedAccount.configDir
      : researchOnly
        ? join(getKoryphaiosClaudeConfigDir(), 'research-only')
        : getKoryphaiosClaudeConfigDir();
    // A remote guest turn or an explicit isolated account never touches the default user login.
    const userLogin = !sandbox && !usesIsolatedAccount && usesUserClaudeLogin();
    if (userLogin) {
      args.push(...CLAUDE_USER_LOGIN_ARGS);
      if (!researchOnly) args.push('--strict-mcp-config');
    }
    const env = buildClaudeCliEnv(claudeConfigDir, userLogin);
    // A Kory tool call may be waiting on the user's answer or approval. Set after
    // the allowlisted build, which refuses keys copied from the host.
    env.MCP_TOOL_TIMEOUT = String(BRIDGE_EXECUTE_TIMEOUT_MS);
    ensureManagedCliDirectory(claudeConfigDir);
    let appliedEffort: string | null = null;
    if (request.reasoningLevel) {
      const cliLevels = await detectEffortLevels(this.spawnChild);
      const modelDef = this.listModels().find(
        (m) => m.id === request.model || m.apiModelId === request.model,
      );
      const allowed = Array.isArray(modelDef?.reasoningLevels)
        ? modelDef.reasoningLevels.filter((l) => !cliLevels || cliLevels.includes(l))
        : cliLevels;
      const effort = mapToEffort(request.reasoningLevel, allowed ?? null);
      if (effort) {
        args.push('--effort', effort);
        appliedEffort = effort;
      } else {
        const thinkingBudget = reasoningLevelToThinkingTokens(request.reasoningLevel);
        if (thinkingBudget !== null) env.MAX_THINKING_TOKENS = thinkingBudget;
        appliedEffort = allowed && allowed.length === 0 ? 'adaptive' : null;
      }
      providerLog.info(
        {
          provider: 'claude',
          model: cliModel,
          requested: request.reasoningLevel,
          applied: appliedEffort,
        },
        'Claude Code reasoning effort applied',
      );
    }

    // Disclose the REAL effort to the model — the CLI doesn't, so without this
    // "what tier are you?" answers are pure confabulation.
    const effortNote =
      appliedEffort === 'adaptive'
        ? ' This model has no fixed effort tiers — it uses adaptive thinking.'
        : appliedEffort
          ? ` Your reasoning effort for this request is set to "${appliedEffort}".`
          : '';
    const systemPrompt = request.systemPrompt?.trim()
      ? `${request.systemPrompt}\n\n${bridgeConfig?.systemInstructions?.[0] ?? HARNESS_SYSTEM_NOTE}${effortNote}`
      : `${bridgeConfig?.systemInstructions?.[0] ?? HARNESS_SYSTEM_NOTE}${effortNote}`;
    const systemPromptArtifact = createPrivateCliTextArtifact('claude-system-prompt', systemPrompt);
    args.push('--append-system-prompt-file', systemPromptArtifact.path);

    // Write the kory MCP server config to the isolated Claude home so the CLI
    // discovers it on startup. This is how the CLI gets access to kory__ tools.
    const mcpConfigs = researchOnly ? null : claudeBridge?.buildMcpConfig(bridgeCtx);
    if (
      !researchOnly &&
      bridgeCtx.sessionId &&
      (!mcpConfigs || mcpConfigs.length === 0) &&
      !resolveKoryBridgeScript()
    ) {
      yield { type: 'error', error: koryBridgeUnavailableError('claude') };
      return;
    }
    let mcpConfigArtifact: ReturnType<typeof createPrivateCliTextArtifact> | null = null;
    if (mcpConfigs && mcpConfigs.length > 0 && userLogin) {
      // Never write into the user's own `.claude.json`.
      mcpConfigArtifact = createPrivateCliTextArtifact(
        'claude-mcp-config',
        JSON.stringify({
          mcpServers: Object.fromEntries(
            mcpConfigs.map((srv) => [
              srv.name,
              { command: srv.command, args: srv.args, env: srv.env },
            ]),
          ),
        }),
        'json',
      );
      args.push('--mcp-config', mcpConfigArtifact.path);
    } else if (mcpConfigs && mcpConfigs.length > 0) {
      try {
        const mcpConfigPath = join(env.CLAUDE_CONFIG_DIR!, '.claude.json');
        if (existsSync(mcpConfigPath)) healManagedCliFile(mcpConfigPath);
        const existing = existsSync(mcpConfigPath)
          ? JSON.parse(readFileSync(mcpConfigPath, 'utf-8'))
          : {};
        existing.mcpServers = existing.mcpServers ?? {};
        for (const srv of mcpConfigs) {
          existing.mcpServers[srv.name] = {
            command: srv.command,
            args: srv.args,
            env: srv.env,
          };
        }
        writeManagedCliFile(mcpConfigPath, JSON.stringify(existing, null, 2));
      } catch (mcpErr) {
        providerLog.warn(
          safeProviderDiagnostic('claude', 'configuration', mcpErr),
          'Failed to write kory MCP config for Claude Code',
        );
      }
    }

    // Claude Code reads hooks from the `hooks` key of settings.json (or plugin
    // hooks.json, or skill/subagent frontmatter) — there is no sibling
    // `hooks.json`, so the file written here previously was never read and the
    // native-tool gate never ran. The managed home's settings.json is
    // Koryphaios-owned and deliberately holds no hooks (see
    // `getKoryphaiosClaudeConfigDir`), so Claude's documented per-run override
    // `--settings <json>` is the correct lever: it layers on top for this turn
    // only and never persists a gate into the managed home.
    const hookConfigs = researchOnly ? null : claudeBridge?.buildHooks(bridgeCtx);
    const settingsJson = claudeBridge
      ? buildClaudePerTurnSettings(hookConfigs, (h) => claudeBridge!.serializeHooks(h))
      : null;
    // Claude layers `--settings` over the config hierarchy rather than
    // replacing it, so the managed auth/transport settings still apply.
    if (settingsJson) args.push('--settings', settingsJson);

    // Remote sandbox, two stacked layers:
    //   1. Soft jail (ALL platforms): scrub the host's other secrets from the
    //      env + redirect HOME so `~/.ssh` etc. resolve to an empty dir.
    //   2. OS jail (Linux bwrap / macOS Seatbelt, where available): kernel-
    //      enforced filesystem + network confinement on top.
    // No-op for local turns or the "trusted" (no-isolation) preset.
    let softCleanup: (() => void) | null = null;
    if (sandbox?.filesystemIsolation) {
      const soft = buildSoftJail(env, [env.CLAUDE_CONFIG_DIR!], {}, request.sessionId);
      Object.assign(env, soft.env);
      softCleanup = soft.cleanup;
    }
    const {
      command: spawnBin,
      args: spawnArgs,
      isolated,
      mechanism,
    } = sandbox
      ? wrapCommand('claude', args, {
          cwd,
          homeDir: env.HOME,
          readonlyConfigDirs: bridgeGrantLease?.grantDirectories(),
          configDirs: [
            env.CLAUDE_CONFIG_DIR!,
            systemPromptArtifact.directory,
            ...attachmentScope.artifacts.map((artifact) => artifact.directory),
          ],
          // The CLI child is the inference transport — it must reach the
          // model endpoint. See inferenceSandboxPolicy.
          policy: inferenceSandboxPolicy(sandbox),
        })
      : { command: 'claude', args, isolated: false, mechanism: 'none' as const };
    assertPrivateValuesAbsentFromArgv(spawnArgs, [prompt, systemPrompt, request.systemPrompt]);
    if (sandbox) {
      providerLog.info(
        {
          provider: 'claude',
          mechanism,
          osIsolated: isolated,
          softJail: !!softCleanup,
          network: sandbox.allowNetwork,
          shell: sandbox.allowShell,
        },
        'Running remote CLI turn under sandbox policy',
      );
    }

    const child = spawnWithPrivateArtifactCleanup(
      () =>
        this.spawnChild(spawnBin, spawnArgs, {
          cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          env,
          // POSIX process-group leader so terminateChildProcess's
          // negative-pid signal reaches CLI grandchildren (tool subprocesses)
          // too. No detached mode on Windows.
          detached: isUnix(),
        }),
      [
        systemPromptArtifact,
        ...(mcpConfigArtifact ? [mcpConfigArtifact] : []),
        ...attachmentScope.artifacts,
      ],
      () => bridgeGrantLease?.cleanup(),
    );
    bridgeGrantLease?.bindToChild(child);

    // A SIGTERM-resistant child must not hold the turn open. Abort/timeout
    // sets the flag, ends the stdout for-await below by destroying the pipe,
    // and runs the SIGTERM → grace → SIGKILL escalation in parallel — the
    // generator finishes even if the child never exits.
    let terminationRequested = false;
    let inputInterruptedBeforeFinish = false;
    let childExited = false;
    let childExitedBeforeTermination = false;
    let observedChildExitCode: number | undefined;
    const recordChildExit = (code: number | null) => {
      if (childExited) return;
      childExited = true;
      childExitedBeforeTermination = !terminationRequested;
      observedChildExitCode = typeof code === 'number' ? code : undefined;
    };
    const observeChildExit = (): boolean => {
      // The ChildProcess properties can already be set even when buffered
      // stdout is not yet drained or the exit listener has not run.
      if (typeof child.exitCode === 'number') {
        recordChildExit(child.exitCode);
      } else if (typeof child.signalCode === 'string') {
        recordChildExit(null);
      }
      return childExited;
    };
    child.once('exit', recordChildExit);
    let resolveTerminated!: () => void;
    const terminated = new Promise<void>((resolve) => {
      resolveTerminated = resolve;
    });
    const onAbort = () => {
      if (terminationRequested) return;
      observeChildExit();
      terminationRequested = true;
      inputInterruptedBeforeFinish = !child.stdin.writableFinished;
      resolveTerminated();
      try {
        child.stdout?.destroy();
      } catch {
        /* already closed */
      }
      try {
        child.stderr?.destroy();
      } catch {
        /* already closed */
      }
      void terminateChildProcess(child, { label: 'claude' });
    };
    request.signal?.addEventListener('abort', onAbort, { once: true });

    // A remote sandbox may cap turn runtime; otherwise use the standard cap.
    const runtimeMs =
      sandbox && sandbox.maxRuntimeSeconds > 0 ? sandbox.maxRuntimeSeconds * 1000 : claudeIdleMs();
    // A sandbox runtime cap is policy and stays a fixed wall clock; otherwise the turn
    // ends after sustained silence, not after a fixed five minutes of healthy work.
    const timeout = idleTurnTimeout(
      request.sessionId,
      runtimeMs,
      () => {
        providerLog.warn({ provider: 'claude' }, 'Claude Code harness timed out — killing CLI');
        onAbort();
      },
      {
        fixed: !!(sandbox && sandbox.maxRuntimeSeconds > 0),
        // A tool call still running (a long build) is silent without being hung.
        deferWhile: () => pendingTools.size > 0,
      },
    );

    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = appendPrivateDiagnostic(stderr, chunk);
    });

    let emittedComplete = false;
    let emittedProviderError = false;
    let deferredComplete: ProviderEvent | undefined;
    let turnFinished = false;
    const finishTurn = () => {
      if (turnFinished) return;
      turnFinished = true;
      timeout.clear();
      request.signal?.removeEventListener('abort', onAbort);
      softCleanup?.();
      if (researchRoot) discardTree(researchRoot);
    };
    const privateInput: { failure?: ReturnType<typeof safeProviderDiagnostic> } = {};
    const unfinishedPrivateInput = () =>
      safeProviderDiagnostic(
        'claude',
        'spawn',
        'Claude Code private input did not finish before the turn ended.',
      );
    const failPrivateInput = (
      reason:
        | 'EPIPE'
        | 'ERR_STREAM_DESTROYED'
        | 'ERR_STREAM_PREMATURE_CLOSE'
        | 'write-error'
        | 'closed-before-finish',
    ) => {
      // A failure after an already requested termination or terminal result is
      // cleanup of this same child, not a new turn result.
      if (
        terminationRequested ||
        emittedComplete ||
        emittedProviderError ||
        turnFinished ||
        privateInput.failure ||
        observeChildExit()
      ) {
        return;
      }
      if (request.signal?.aborted) {
        onAbort();
        return;
      }
      privateInput.failure = safeProviderDiagnostic(
        'claude',
        'spawn',
        `Claude Code private input failed (${reason}).`,
      );
      onAbort();
      providerLog.error(privateInput.failure, 'Failed to write prompt to Claude Code stdin');
    };
    const onPrivateInputError = (error: unknown) => {
      // Never include the raw write error, private prompt, path, or payload.
      let code: unknown;
      try {
        code =
          error && typeof error === 'object'
            ? Object.getOwnPropertyDescriptor(error, 'code')?.value
            : undefined;
      } catch {
        // An unreadable code is no extra diagnostic evidence.
      }
      failPrivateInput(
        code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED' || code === 'ERR_STREAM_PREMATURE_CLOSE'
          ? code
          : 'write-error',
      );
    };
    // This is the owned child stream, not a shared/global listener. Keep the
    // error observer for its lifetime: teardown can finish the generator
    // before a pending writable callback reports its late failure.
    child.stdin.on('error', onPrivateInputError);
    child.stdin.once('close', () => {
      if (!child.stdin.writableFinished) failPrivateInput('closed-before-finish');
    });
    // Feed the prompt via stdin (no arg-length limits, no shell escaping).
    try {
      writePrivatePromptToStdin(child, prompt);
    } catch (err) {
      onPrivateInputError(err);
    }

    const decoder = new TextDecoder();
    let buffer = '';
    let sawContent = false;
    // Correlate tool_use (assistant msg) → tool_result (user msg) for non-file tools.
    const pendingTools = new Map<
      string,
      { name: string; input: Record<string, unknown>; startedAt: number }
    >();
    // Indices of thinking blocks currently open in the raw stream. A
    // `content_block_stop` for one of them is the reasoning's real end; the
    // CLI's tool_use is reported only after it has run.
    const thinkingBlocks = new Set<number>();
    const assistantText = new CliAssistantText();

    let substitutedModel = false;
    try {
      try {
        readStream: for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
          if (privateInput.failure) break readStream;
          const bounded = appendBoundedProviderFrames(
            buffer,
            decoder.decode(chunk, { stream: true }),
          );
          buffer = bounded.remainder;

          for (const line of bounded.frames) {
            // A complete newline-terminated frame is progress. Partial bytes
            // stay in the remainder and never re-arm the idle clock, so a
            // child drip-feeding newline-less bytes cannot stall forever.
            timeout.reset();
            const raw = line.trim();
            if (!raw) continue;
            let envelope: ClaudeStreamEnvelope;
            try {
              envelope = JSON.parse(raw) as ClaudeStreamEnvelope;
            } catch {
              providerLog.debug(
                safeProviderDiagnostic('claude', 'stdout', raw),
                'claude-code: skipping non-JSON stream line',
              );
              continue;
            }
            const actual = selected && claudeRootModel(envelope);
            if (
              selected &&
              actual &&
              (selected.family !== actual.family ||
                (selected.version && actual.version && selected.version !== actual.version) ||
                (selected.date && actual.date && selected.date !== actual.date))
            ) {
              substitutedModel = true;
              onAbort();
              break readStream;
            }
            for (const event of this.mapEnvelope(
              envelope,
              pendingTools,
              thinkingBlocks,
              assistantText,
            )) {
              if (privateInput.failure) break readStream;
              if (
                event.type === 'content_delta' ||
                event.type === 'thinking_delta' ||
                event.type === 'file_edit' ||
                event.type === 'tool_executed'
              ) {
                sawContent = true;
              }
              if (event.type === 'complete') {
                if (emittedProviderError || terminationRequested) continue;
                if (deferredComplete || !child.stdin.writableFinished) {
                  // Keep draining stdout: an unread tool_result could otherwise
                  // indefinitely defer the existing idle deadline. Decide only
                  // at the existing exit/termination boundary, never await stdin.
                  deferredComplete ??= event;
                  continue;
                }
                emittedComplete = true;
              } else if (event.type === 'error') {
                // Mark this before yielding: the caller may pause or return here.
                emittedProviderError = true;
                deferredComplete = undefined;
              }
              yield event;
            }
          }
        }
      } catch (err: unknown) {
        if (emittedProviderError) {
          onAbort();
          finishTurn();
          return;
        }
        if (privateInput.failure || inputInterruptedBeforeFinish) {
          finishTurn();
          if (!request.signal?.aborted) {
            const diagnostic = privateInput.failure ?? unfinishedPrivateInput();
            yield { type: 'error', error: safeProviderFailureMessage('claude', diagnostic) };
          }
        } else if (!(err instanceof Error && err.name === 'AbortError')) {
          onAbort();
          const diagnostic = safeProviderDiagnostic('claude', 'stream', err);
          providerLog.error(diagnostic, 'Claude Code harness stream failed');
          finishTurn();
          yield { type: 'error', error: safeProviderFailureMessage('claude', diagnostic) };
        }
        finishTurn();
        return;
      }

      // Exit-code wait is raced against termination: after abort/timeout the
      // exit event may never arrive, and this await must not re-park the turn.
      const exitCode: number = await Promise.race([
        new Promise<number>((resolve) => {
          if (child.exitCode !== null) return resolve(child.exitCode);
          child.once('exit', (code) => resolve(code ?? 0));
        }),
        terminated.then(() => -1),
      ]);

      // No private-input wait at or after the existing process/termination boundary.
      observeChildExit();
      finishTurn();

      if (request.signal?.aborted || emittedProviderError) return;

      if (privateInput.failure) {
        yield { type: 'error', error: safeProviderFailureMessage('claude', privateInput.failure) };
        return;
      }

      if (substitutedModel) {
        yield {
          type: 'error',
          error: 'Claude Code selected a different model. Refresh models and retry.',
          errorTransient: false,
        };
        return;
      }

      // A genuine nonzero exit without content retains its existing stderr
      // classification even if the private write never finished. A first
      // active input failure has already returned above; a late write failure
      // cannot replace this observed exit or destroy its buffered stdout.
      const actualRefusalExitCode =
        childExitedBeforeTermination &&
        observedChildExitCode !== undefined &&
        observedChildExitCode !== 0 &&
        !sawContent
          ? observedChildExitCode
          : undefined;
      if (
        actualRefusalExitCode === undefined &&
        !emittedComplete &&
        (inputInterruptedBeforeFinish || !child.stdin.writableFinished)
      ) {
        yield {
          type: 'error',
          error: safeProviderFailureMessage('claude', unfinishedPrivateInput()),
        };
        return;
      }
      if (actualRefusalExitCode === undefined && deferredComplete && terminationRequested) {
        const diagnostic = safeProviderDiagnostic(
          'claude',
          'stream',
          'Claude Code turn ended before its pending completion could be confirmed.',
        );
        yield { type: 'error', error: safeProviderFailureMessage('claude', diagnostic) };
        return;
      }

      const classifiedExitCode = actualRefusalExitCode ?? exitCode;
      if (classifiedExitCode !== 0 && !sawContent) {
        const diagnostic = safeProviderDiagnostic('claude', 'stderr', stderr, {
          exitCode: classifiedExitCode,
        });
        providerLog.warn(diagnostic, 'Claude Code CLI exited unsuccessfully');
        yield {
          type: 'error',
          error: safeProviderFailureMessage('claude', diagnostic, {
            authenticationAction: 'Run "claude login", then reconnect.',
          }),
        };
        return;
      }

      if (!emittedComplete) {
        emittedComplete = true;
        yield deferredComplete ?? { type: 'complete', finishReason: 'end_turn' };
      }
    } finally {
      // The consumer can return while paused at any yielded event. Release
      // this turn's own timer/listener/artifacts and stop only its own child.
      if (!turnFinished) {
        onAbort();
        finishTurn();
      }
    }
  }

  private *mapEnvelope(
    envelope: ClaudeStreamEnvelope,
    pendingTools: Map<string, { name: string; input: Record<string, unknown>; startedAt: number }>,
    thinkingBlocks: Set<number>,
    assistantText: CliAssistantText,
  ): Generator<ProviderEvent> {
    switch (envelope.type) {
      case 'stream_event': {
        const event = envelope.event;
        if (!event) return;
        if (event.type === 'content_block_start') {
          assistantText.startBlock(event.index);
          const blockType = event.content_block?.type;
          if (blockType === 'thinking' || blockType === 'redacted_thinking') {
            if (typeof event.index === 'number') thinkingBlocks.add(event.index);
            yield {
              type: 'thinking_delta',
              thinking: event.content_block?.thinking ?? '',
              started: true,
            };
          } else {
            // Text or a tool call starting: whatever reasoning preceded it ended.
            yield { type: 'thinking_stop' };
            if (blockType === 'text' && event.content_block?.text) {
              assistantText.append(event.index, event.content_block.text);
              yield { type: 'content_delta', content: event.content_block.text };
            }
          }
        } else if (event.type === 'content_block_stop') {
          assistantText.stopBlock(event.index);
          if (typeof event.index === 'number' && thinkingBlocks.delete(event.index)) {
            yield { type: 'thinking_stop' };
          }
        } else if (event.type === 'content_block_delta') {
          const delta = event.delta;
          if (delta?.type === 'text_delta' && delta.text) {
            assistantText.append(event.index, delta.text);
            yield { type: 'content_delta', content: delta.text };
          } else if (delta?.type === 'thinking_delta') {
            // Headless CLI redacts the reasoning text (thinking:"") and only
            // reports estimated_tokens — surface the progress so the UI shows
            // a live thinking indicator instead of nothing.
            const est = (delta as { estimated_tokens?: number }).estimated_tokens;
            if (delta.thinking || typeof est === 'number') {
              yield {
                type: 'thinking_delta',
                thinking: delta.thinking ?? '',
                ...(typeof est === 'number' ? { thinkingTokens: est } : {}),
              };
            }
          }
        } else if (event.type === 'message_start') {
          assistantText.reset();
          const u = event.message?.usage;
          if (!u) return;
          yield {
            type: 'usage_update',
            tokensIn: u.input_tokens,
            tokensOut: u.output_tokens,
            // Cached prompt tokens (read + written) still occupy the context
            // window — without them the context bar reads near-zero.
            tokensCache: (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
            tokensCacheRead: u.cache_read_input_tokens,
            tokensCacheWrite: u.cache_creation_input_tokens,
          };
        }
        return;
      }
      case 'assistant': {
        // A completed message can be the first text exposure for a block even
        // when the CLI was started with partial messages enabled.
        const msg = envelope.message;
        if (!msg || typeof msg === 'string' || !Array.isArray(msg.content)) return;
        const missingText = assistantText.finish(
          msg.content,
          envelope.uuid,
          !!envelope.parent_tool_use_id,
        );
        for (const [index, block] of msg.content.entries()) {
          const text = missingText.get(index);
          if (text) yield { type: 'content_delta', content: text };
          if (block.type !== 'tool_use' || !block.name) continue;
          const input = (block.input ?? {}) as Record<string, unknown>;
          yield* this.mapToolUse(block.id ?? '', block.name, input, pendingTools);
        }
        return;
      }
      case 'user': {
        // Surface completed results in addition to any live file diff.
        const msg = envelope.message;
        if (!msg || typeof msg === 'string' || !Array.isArray(msg.content)) return;
        for (const block of msg.content) {
          if (block.type !== 'tool_result' || !block.tool_use_id) continue;
          const pending = pendingTools.get(block.tool_use_id);
          if (!pending) continue;
          pendingTools.delete(block.tool_use_id);
          yield {
            type: 'tool_executed',
            toolCallId: block.tool_use_id,
            toolName: pending.name,
            toolInput: JSON.stringify(pending.input),
            toolOutput: flattenToolResult(block.content),
            isError: block.is_error === true,
            durationMs: Math.max(1, Date.now() - pending.startedAt),
          };
        }
        return;
      }
      case 'rate_limit_event': {
        // Subscription quota signal — surfaced to the billing/subscription route.
        if (envelope.rate_limit_info) {
          recordClaudeCodeRateLimit(envelope.rate_limit_info);
        }
        return;
      }
      case 'result': {
        if (envelope.usage) {
          const u = envelope.usage;
          const cache = (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
          yield {
            type: 'usage_update',
            tokensIn: u.input_tokens,
            tokensOut: u.output_tokens,
            tokensCache: cache,
            tokensCacheRead: u.cache_read_input_tokens,
            tokensCacheWrite: u.cache_creation_input_tokens,
            // The result receipt sums every internal request of the turn (each
            // tool round re-reads the whole prefix), so it is billing evidence,
            // not live occupancy. Each request's `message_start` above is the
            // per-request context snapshot the meter keeps.
            estimated: true,
            billingTokensIn: (u.input_tokens ?? 0) + cache,
            billingTokensOut: u.output_tokens,
          };
        }
        if (envelope.is_error) {
          const diagnostic = safeProviderDiagnostic('claude', 'stdout', extractError(envelope));
          providerLog.warn(diagnostic, 'Claude Code CLI reported a request failure');
          yield {
            type: 'error',
            error: safeProviderFailureMessage('claude', diagnostic),
          };
          return;
        }
        yield {
          type: 'complete',
          finishReason: envelope.stop_reason === 'tool_use' ? 'tool_use' : 'end_turn',
        };
        return;
      }
      case 'error': {
        const diagnostic = safeProviderDiagnostic('claude', 'stdout', extractError(envelope));
        providerLog.warn(diagnostic, 'Claude Code CLI emitted an error event');
        yield { type: 'error', error: safeProviderFailureMessage('claude', diagnostic) };
        return;
      }
      case 'system': {
        // The 'init' subtype fires at session start and lists all slash commands.
        if (envelope.subtype === 'init' && Array.isArray(envelope.slash_commands)) {
          yield {
            type: 'cli_commands',
            cliCommands: buildCliCommands(envelope.slash_commands),
          };
        }
        return;
      }
      default:
        return;
    }
  }

  /** Map a built-in tool_use block → a display event (file_edit for writes, else pending). */
  private *mapToolUse(
    id: string,
    name: string,
    input: Record<string, unknown>,
    pendingTools: Map<string, { name: string; input: Record<string, unknown>; startedAt: number }>,
  ): Generator<ProviderEvent> {
    if (id) pendingTools.set(id, { name, input, startedAt: Date.now() });
    const filePath = typeof input.file_path === 'string' ? input.file_path : undefined;
    if (name === 'Write' && filePath) {
      yield {
        type: 'file_edit',
        filePath,
        fileContent: String(input.content ?? ''),
        fileOperation: 'create',
      };
      return;
    }
    if (name === 'Edit' && filePath) {
      yield {
        type: 'file_edit',
        filePath,
        fileOldContent: typeof input.old_string === 'string' ? input.old_string : undefined,
        fileContent: String(input.new_string ?? ''),
        fileOperation: 'edit',
      };
      return;
    }
    if (name === 'MultiEdit' && filePath && Array.isArray(input.edits)) {
      for (const e of input.edits as Array<{ old_string?: string; new_string?: string }>) {
        yield {
          type: 'file_edit',
          filePath,
          fileOldContent: e.old_string,
          fileContent: String(e.new_string ?? ''),
          fileOperation: 'edit',
        };
      }
      return;
    }
  }
}

function flattenToolResult(
  content: string | Array<{ type?: string; text?: string }> | undefined,
): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => c?.text ?? '').join('');
  return '';
}

function extractError(envelope: ClaudeStreamEnvelope): string | undefined {
  if (typeof envelope.error === 'string') return envelope.error;
  if (envelope.error && typeof envelope.error === 'object' && envelope.error.message) {
    return envelope.error.message;
  }
  if (typeof envelope.message === 'string') return envelope.message;
  if (typeof envelope.result === 'string' && envelope.is_error) return envelope.result;
  return undefined;
}

/** Serialize the conversation into a single prompt for the CLI's print mode. */
function buildPrompt(messages: ProviderMessage[], attachments: CliAttachmentScope): string {
  const turns = messages.filter((m) => m.role !== 'system');

  // Single user turn → send its text verbatim (most common chat case).
  if (turns.length === 1 && turns[0].role === 'user') {
    return attachments.renderContent(turns[0].content);
  }

  const lines: string[] = [];
  for (const m of turns) {
    const text = attachments.renderContent(m.content);
    if (!text.trim()) continue;
    const label = m.role === 'assistant' ? 'Assistant' : m.role === 'tool' ? 'Tool result' : 'User';
    lines.push(`${label}: ${text}`);
  }
  return lines.join('\n\n');
}
