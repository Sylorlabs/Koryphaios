// OpenAI Codex subscription provider — runs the official local `codex` CLI.
//
// Koryphaios never copies, refreshes, or sends the CLI's ChatGPT credential.
// The installed, logged-in CLI owns authentication and performs each turn.

import { laneRun } from '../runtime/lanes';
import { idleTurnTimeout } from '../runtime/user-wait';
import type {
  ModelDef,
  ModelSpeedTier,
  ProviderConfig,
  ProviderContextWindowControl,
} from '@koryphaios/shared';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { StringDecoder } from 'node:string_decoder';
import { whichBinary } from './cli-detection';
import {
  listAllCliAccounts,
  resolveCliAccountById,
  type DiscoveredCliAccount,
} from './cli-accounts';
import {
  type LifecycleCapabilities,
  type Provider,
  type ProviderEvent,
  type ProviderLifecycle,
  type ProviderMessage,
  type StreamRequest,
} from './types';
import { providerLog } from '../logger';
import { getCliBridge, getKoryphaiosCodexHome, serializeCodexMcpProfile } from './cli-bridges';
import { streamCodexAppTurn, type CodexAppTurnOptions } from './codex-app-turn';
import { CodexAppServer, CodexRpcError } from './codex-app-server';
import type { CliMcpServerConfig } from './cli-bridge-contract';
import { BRIDGE_EXECUTE_TIMEOUT_MS } from './freebuff-bridge-timeouts';
import { koryBridgeUnavailableError, resolveKoryBridgeScript } from './kory-cli-mcp-config';
import { buildSoftJail } from '../collaboration/sandbox-runner';
import {
  assertPrivateValuesAbsentFromArgv,
  spawnWithPrivateArtifactCleanup,
  writePrivatePromptToStdin,
} from './private-cli-transport';
import { createCliAttachmentScope, type CliAttachmentScope } from './cli-attachments';
import {
  appendPrivateDiagnostic,
  safeProviderDiagnostic,
  safeProviderFailureMessage,
  type SafeProviderDiagnostic,
} from './provider-diagnostics';
import { writeManagedCliFile } from './managed-cli-storage';
import { appendBoundedProviderFrames } from './bounded-provider-stream';
import {
  readAdvertisedServiceTiers,
  resolveAdvertisedServiceTier,
  SPEED_TIER_FAST_CODEX,
  SPEED_TIER_ULTRAFAST_CODEX,
} from './speed-tiers';
import { createKoryBridgeGrantLease } from './bridge-grant';
import { buildProviderCliEnv } from './cli-environment';
import {
  CODEX_CONTEXT_WINDOW_MIN,
  applyCodexContextWindowOverride,
  codexContextWindowControl,
  enrichCodexModelsWithCliCache,
  readAllCodexModelsCaches,
  type CodexCliModelMeta,
} from './codex-models-cache';
import { applyModelsDevMetadata, refreshModelsDevCache } from './models-dev';
import { recordedToolInput, recordedToolName, recordedToolOutput } from './recorded-tool';
import { terminateChildProcess } from './terminate-child';
import { isUnix } from '../runtime/platform';
import { discardTree } from '../runtime/discard-tree';

const CODEX_TIMEOUT_MS = 300_000;
function codexIdleMs(): number {
  const raw = Number(process.env.KORY_TEST_CODEX_IDLE_MS ?? '');
  return Number.isFinite(raw) && raw > 0 ? raw : CODEX_TIMEOUT_MS;
}
/** Absolute bound for one codex turn. The CLI's own "waiting for network"
 *  reconnect notices are complete JSONL lines, so they re-arm the idle
 *  clock by design (they are real progress while the CLI retries). Without
 *  a ceiling a permanently unreachable backend would hold the turn open
 *  forever on keepalive lines alone. 4x the idle window, deferred while a
 *  tool/command item is open (genuine work in progress). */
const CODEX_CEILING_FACTOR = 4;

const CODEX_MODEL_LIST_TIMEOUT_MS = 15_000;
const CODEX_MODELS_CACHE_MS = 5 * 60_000;

// ─── Transient Codex failure classification ────────────────────────────────
// The `codex exec` binary has its own internal retry loop ("Reconnecting...
// 1/5"). When the ChatGPT side blips ("Something went wrong", stream
// disconnect), the CLI exhausts that loop and exits nonzero. That is a
// transient transport failure, not a turn failure — the registry retries it.
// Shared with codex-auth.ts, which shells the same binary and sees the same
// stderr shapes. Keep this as the single source of truth; do not duplicate
// these patterns.

/** Substrings that always mean "fix credentials", never "retry the turn". */
const CODEX_AUTH_FAILURE_MARKERS = [
  'invalid api key',
  'invalid_api_key',
  'invalid-api-key',
  'unauthorized',
  'unauthorised',
  'unauthenticated',
  'forbidden',
  'authentication',
  'authenticate',
  'not signed in',
  'not logged in',
  'not authenticated',
  'login required',
  'login expired',
  'log in',
  'signin',
  'sign in',
  'sign-in',
  'codex login',
  'auth.json',
  'auth file',
  'no auth',
  'missing auth',
  'credential',
  'invalid token',
  'expired token',
  'token expired',
  'refresh token',
];

/**
 * Substrings of the codex-chatgpt-web turn broker's stale-binding errors.
 * The broker mints a fresh turn token per turn, so a token that is invalid,
 * expired, revoked, or already finished is always recoverable by retrying the
 * turn (fresh process → fresh token) — never by fixing credentials. Shapes:
 * - `turn token is invalid, expired, or revoked` (broker `claim`, generic)
 * - `turn token is invalid or expired` (broker owner-path twin)
 * - `... which has already finished. This Codex Native action can no longer
 *   run.` (broker `claim`, specific retired-turn twin)
 * - `... has already finished; this Codex Native action can no longer run.`
 *   (broker binding-path twin)
 * Deliberately worded so none contains the fail-closed auth markers
 * (`invalid token`, `expired token`, `token expired` need the reverse order).
 */
const CODEX_TURN_TOKEN_FAILURE_MARKERS = [
  'turn token is invalid, expired, or revoked',
  'turn token is invalid or expired',
  'has already finished',
];

/** True when the text reports a stale turn-token binding — always retriable
 *  with a fresh turn, never a credentials problem. */
export function isCodexTurnTokenFailure(value: unknown): boolean {
  const text = codexFailureText(value).toLowerCase();
  if (!text) return false;
  return CODEX_TURN_TOKEN_FAILURE_MARKERS.some((marker) => text.includes(marker));
}

/**
 * Substrings of the CLI's own transient ChatGPT-side blips (stderr text and
 * the sanitized user messages below). `transient` is deliberately included so
 * the honest user-facing message this module emits stays machine-recognizable
 * as retriable when it flows back through the registry retry check.
 */
const CODEX_TRANSIENT_FAILURE_MARKERS = [
  'transient',
  'stream disconnected',
  'disconnected before completion',
  'something went wrong',
  'reconnecting',
  'ended the turn',
  'socket hang up',
  'socket hangup',
  'hang up',
  'hangup',
  'econnreset',
  'econnaborted',
  'etimedout',
  'connection reset',
  'connection aborted',
  'connection refused',
  'timed out',
  'timeout',
  'deadline exceeded',
  'service unavailable',
  'temporarily unavailable',
  'bad gateway',
  'gateway timeout',
  'internal server error',
  'overloaded',
  'over capacity',
  'rate limit',
  'rate_limit',
  'too many requests',
  '429',
  '500',
  '502',
  '503',
  '504',
  'fetch failed',
  'failed to fetch',
  'upstream',
  'network error',
  'try again',
];

function codexFailureText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value instanceof Error) {
    const cause = value.cause instanceof Error ? ` ${value.cause.message}` : '';
    return `${value.name} ${value.message}${cause}`;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return [record.message, record.error, record.type, record.code]
      .filter((part): part is string => typeof part === 'string')
      .join(' ');
  }
  return value === undefined || value === null ? '' : String(value);
}

/** True when the text means "fix credentials" — always fail-closed, never retried. */
export function isCodexAuthFailure(value: unknown): boolean {
  const text = codexFailureText(value).toLowerCase();
  if (!text) return false;
  return CODEX_AUTH_FAILURE_MARKERS.some((marker) => text.includes(marker));
}

/**
 * True for the CLI's own interim reconnect notices. `codex exec --json`
 * emits these as top-level `{"type":"error"}` events while it is still
 * retrying internally (up to 5 times, then the HTTPS fallback and
 * "waiting for network"). They are progress, not a terminal failure —
 * treating them as terminal aborts the CLI's retry loop at 2/5 and burns a
 * whole registry attempt while the orphaned child keeps running.
 */
export function isCodexReconnectProgress(value: unknown): boolean {
  const text = codexFailureText(value).toLowerCase();
  if (!text) return false;
  return (
    text.includes('reconnecting...') ||
    text.includes('reconnecting…') ||
    text.includes('stream disconnected - retrying') ||
    text.includes('waiting for network')
  );
}

/**
 * True for the CLI's transient ChatGPT-side blips. Auth-looking text stays
 * fail-closed even when wrapped in retryable-sounding words. Stale
 * turn-token bindings are retriable: a fresh turn mints a fresh token.
 */
export function isTransientCodexFailure(value: unknown): boolean {
  const text = codexFailureText(value).toLowerCase();
  if (!text) return false;
  if (CODEX_AUTH_FAILURE_MARKERS.some((marker) => text.includes(marker))) return false;
  if (isCodexTurnTokenFailure(value)) return true;
  return CODEX_TRANSIENT_FAILURE_MARKERS.some((marker) => text.includes(marker));
}

/**
 * Honest user-facing message for a transient ChatGPT disconnect. The raw
 * stderr stays in server logs via safeProviderDiagnostic; the banner carries
 * no upstream detail.
 */
export function codexTransientFailureMessage(): string {
  return 'Codex hit a transient ChatGPT disconnect. Nothing was lost — retry the turn.';
}

/** Same banner with the attempt count, for when registry retries are exhausted. */
export function codexTransientExhaustedMessage(attempts: number): string {
  const total = Number.isFinite(attempts) && attempts > 0 ? Math.floor(attempts) : 1;
  return `Codex hit a transient ChatGPT disconnect after ${total} ${total === 1 ? 'attempt' : 'attempts'}. Nothing was lost — retry the turn.`;
}

/** Fail-closed auth message — never retried: it carries the codex-login
 * markers isCodexAuthFailure checks for, so the registry surfaces it as-is. */
function codexAuthFailureMessage(diagnostic: SafeProviderDiagnostic): string {
  return safeProviderFailureMessage('codex', diagnostic, {
    authenticationAction: 'Run "codex login", then reconnect.',
  });
}

/** Raw `model/list` fields that advertise faster serving tiers. Both the
 *  CLI-backed `codex` provider and the managed `codex-auth` provider normalize
 *  through this one path. */
export interface CodexSpeedTierSource {
  serviceTiers?: unknown;
  supportedServiceTiers?: unknown;
  additionalSpeedTiers?: unknown;
  defaultServiceTier?: unknown;
}

type CodexCliModel = CodexSpeedTierSource & {
  id?: string;
  model?: string;
  displayName?: string;
  description?: string;
  hidden?: boolean;
  isDefault?: boolean;
  supportedReasoningEfforts?: Array<{ reasoningEffort?: string } | null>;
  defaultReasoningEffort?: string;
  inputModalities?: string[];
};

/** Map catalog ids onto canonical composer tier ids with verified CLI mappings.
 *  Codex's current catalog calls Fast `priority` (display name "Fast"), while
 *  the CLI config value and older catalogs use `fast`. */
const CODEX_CATALOG_TIER_TO_CANONICAL = new Map([['priority', 'fast']]);

const CODEX_CLI_SERVICE_TIER_BY_SPEED = new Map<string, string>([
  ['fast', 'fast'],
  ['ultrafast', 'ultrafast'],
]);

const CODEX_SPEED_TIER_DESCRIPTORS: Record<string, ModelSpeedTier> = {
  fast: SPEED_TIER_FAST_CODEX,
  ultrafast: SPEED_TIER_ULTRAFAST_CODEX,
};

/** Normalize a Codex `model/list` entry into the composer's speed tiers.
 *  `serviceTiers` wins when present; an explicit empty list means no speed
 *  options, and legacy fields (`supportedServiceTiers`, then deprecated
 *  `additionalSpeedTiers`) are read only when the current field is absent.
 *  Accept new tier IDs from the local app-server catalog without guessing
 *  availability from the model name. */
export function normalizeCodexSpeedTiers(
  model: CodexSpeedTierSource | null | undefined,
): ModelSpeedTier[] {
  return (
    readAdvertisedServiceTiers(
      [model?.serviceTiers, model?.supportedServiceTiers, model?.additionalSpeedTiers],
      {
        aliases: CODEX_CATALOG_TIER_TO_CANONICAL,
        descriptions: CODEX_SPEED_TIER_DESCRIPTORS,
        defaultId: model?.defaultServiceTier,
      },
    ) ?? []
  );
}

export function codexCliModelDefinition(
  model: CodexCliModel,
  account: DiscoveredCliAccount,
): ModelDef | null {
  const cliModel = typeof model.model === 'string' ? model.model : model.id;
  if (!cliModel) return null;
  const reasoningLevels = (model.supportedReasoningEfforts ?? [])
    .map((entry) => entry?.reasoningEffort)
    .filter((level): level is string => typeof level === 'string' && level.length > 0);
  const speedTiers = normalizeCodexSpeedTiers(model);
  return {
    // The provider model is account-scoped. The real model name stays in
    // apiModelId and is the only value passed to `codex --model`.
    id: `codex-account:${Buffer.from(account.id).toString('base64url')}:${cliModel}`,
    apiModelId: cliModel,
    accountId: account.id,
    name: `${model.displayName?.trim() || cliModel} · ${account.label}`,
    provider: 'codex',
    contextWindow: 0,
    contextVerified: false,
    maxOutputTokens: 0,
    costPerMInputTokens: 0,
    costPerMOutputTokens: 0,
    canReason: reasoningLevels.length > 0,
    reasoningLevels,
    supportsFastMode: speedTiers.some((tier) => tier.id === 'fast' || tier.id === 'ultrafast'),
    ...(speedTiers.length > 0 ? { speedTiers } : {}),
    supportsAttachments: model.inputModalities?.includes('image') === true,
    supportsStreaming: true,
    tier: model.isDefault ? 'flagship' : undefined,
  };
}

/** Query the official local app-server protocol. This returns exactly the
 * models the installed, authenticated Codex CLI makes available to this user. */
async function queryCliModels(
  binary: string,
  account: DiscoveredCliAccount,
  spawnChild: typeof spawn = spawn,
): Promise<CodexCliModel[]> {
  const server = new CodexAppServer(account.profileDir, binary, {
    discovery: {
      spawnChild,
      env: buildProviderCliEnv('codex', {
        CODEX_HOME: account.profileDir,
        HOME: account.profileDir,
        USERPROFILE: account.profileDir,
      }),
      timeoutMs: CODEX_MODEL_LIST_TIMEOUT_MS,
    },
  });
  try {
    return await server.listModels();
  } finally {
    await server.close();
  }
}

type KoryToolEnvelope = {
  name: string;
  input: Record<string, unknown>;
};

const KORY_TOOL_OPEN = '<KORY_TOOL_CALL>';
const KORY_TOOL_CLOSE = '</KORY_TOOL_CALL>';

/** Convert Codex's explicit control-plane envelope into Kory tool events. */
export function extractKoryToolEnvelope(
  text: string,
  allowedToolNames: readonly string[],
): { content: string; tool?: KoryToolEnvelope } {
  const start = text.indexOf(KORY_TOOL_OPEN);
  const end = text.indexOf(KORY_TOOL_CLOSE, start + KORY_TOOL_OPEN.length);
  if (start === -1 || end === -1) return { content: text };

  const raw = text.slice(start + KORY_TOOL_OPEN.length, end).trim();
  try {
    const parsed = JSON.parse(raw) as { name?: unknown; input?: unknown };
    if (
      typeof parsed.name !== 'string' ||
      !allowedToolNames.includes(parsed.name) ||
      !parsed.input ||
      typeof parsed.input !== 'object' ||
      Array.isArray(parsed.input)
    ) {
      return { content: text };
    }
    return {
      content: `${text.slice(0, start)}${text.slice(end + KORY_TOOL_CLOSE.length)}`.trim(),
      tool: { name: parsed.name, input: parsed.input as Record<string, unknown> },
    };
  } catch (err: unknown) {
    providerLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'Codex tool tag parse failed — returning raw text',
    );
    return { content: text };
  }
}

/** Tolerant reading of an MCP tool item from Codex's JSONL. Shapes vary by
 *  CLI version (server_name/tool_name/arguments vs server/tool/input), so
 *  every field has fallbacks. Returns null when this is not an MCP item. */
function describeMcpItem(item: Record<string, unknown> | undefined): {
  name: string | undefined;
  input: string;
  output: string;
  isError: boolean;
} | null {
  const rawType = typeof item?.type === 'string' ? (item.type as string) : '';
  if (!/mcp/i.test(rawType)) return null;
  const record = item as Record<string, unknown>;
  const server =
    asText(record.server_name) ?? asText(record.server) ?? asText(record.server_label) ?? 'server';
  const tool = recordedToolName(record) ?? recordedToolName({ name: record.tool });
  const name = tool ? (tool.startsWith('mcp__') ? tool : `mcp__${server}__${tool}`) : undefined;
  const inputValue = record.arguments ?? record.input ?? record.parameters;
  const outputValue = record.result ?? record.output ?? record.response ?? record.error;
  const result =
    outputValue && typeof outputValue === 'object' ? (outputValue as Record<string, unknown>) : {};
  return {
    name,
    input: JSON.stringify(recordedToolInput(inputValue)),
    output: recordedToolOutput(outputValue),
    isError:
      record.status === 'error' ||
      record.is_error === true ||
      record.error != null ||
      result.isError === true,
  };
}

function asText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** Read a Codex reasoning item as displayable thinking. Older CLIs emit
 *  `{ type: 'reasoning', text }`; newer ones emit
 *  `{ type: 'reasoning', summary: [{ text }, ...] }` with no top-level text.
 *  Summary entries each narrate one step, so they join as paragraphs.
 *  The trailing break is load-bearing: every thinking_delta from Codex is one
 *  COMPLETED item, and the WS coalescer concatenates consecutive thinking
 *  payloads verbatim — without it, separate summaries glue mid-word
 *  ("failureInspected"). Token-streaming providers are untouched; this only
 *  shapes Codex payloads. Returns null when there is nothing to show. */
function describeReasoningText(item: Record<string, unknown> | undefined): string | null {
  if (!item) return null;
  const parts: string[] = [];
  const direct =
    asText(item.text) ??
    (item.text != null && String(item.text).trim() ? String(item.text) : undefined);
  if (direct) parts.push(direct);
  if (Array.isArray(item.summary)) {
    for (const entry of item.summary) {
      const text = asText((entry as Record<string, unknown> | null)?.text);
      if (text) parts.push(text);
    }
  }
  if (parts.length === 0) return null;
  return `${parts.join('\n\n')}\n\n`;
}

/** Surface a native Codex tool item the translator has no dedicated branch
 *  for (file_change, web_search, todo_list, …) as a display-only activity
 *  row. Shapes vary by CLI version, so every field has fallbacks.
 *  Like command_execution, the action already ran
 *  inside the CLI, so this must never become a tool_use the manager would
 *  execute a second time. */
function describeNativeToolItem(
  toolName: string,
  item: Record<string, unknown>,
): { toolName: string; toolInput: string; toolOutput: string } {
  const inputValue = { ...recordedToolInput(item.input ?? item.arguments) };
  for (const key of ['command', 'query', 'path', 'file', 'items', 'changes']) {
    if (item[key] !== undefined) inputValue[key] = item[key];
  }
  const outputValue =
    item.aggregated_output ??
    item.output ??
    item.result ??
    item.response ??
    item.diff ??
    item.summary ??
    '';
  const outputText =
    typeof outputValue === 'string' ? outputValue : JSON.stringify(outputValue ?? '');
  return {
    toolName,
    toolInput: JSON.stringify(inputValue),
    toolOutput: outputText,
  };
}

/** Keep `open` equal to the tool-like items that started and have not completed. */
export function trackCodexOpenItem(open: Set<string>, event: Record<string, unknown>): void {
  const item = event.item as { id?: unknown; type?: unknown } | undefined;
  if (!item || typeof item.id !== 'string') return;
  if (item.type === 'agent_message' || item.type === 'reasoning') return;
  if (event.type === 'item.started') open.add(item.id);
  else if (event.type === 'item.completed') open.delete(item.id);
}

/** Translate the public Codex CLI JSONL protocol into Kory events. Codex does
 * not expose private chain-of-thought; with model_reasoning_summary enabled it
 * emits a safe textual summary as a reasoning item, which we can show. */
export function codexJsonEvents(
  event: Record<string, unknown>,
  allowedToolNames: readonly string[],
  accountId?: string,
): { events: ProviderEvent[]; completed: boolean } {
  const events: ProviderEvent[] = [];
  const item = event.item as Record<string, unknown> | undefined;
  // MCP tool calls already executed inside the kory bridge server — surface
  // them display-only (tool_executed), never as tool_use (which the manager
  // would execute a second time through ToolRegistry).
  if (event.type === 'item.completed') {
    const mcp = describeMcpItem(item);
    if (mcp) {
      if (isCodexTurnTokenFailure(mcp.output)) {
        // A Native2 connector call failed on a stale turn-token binding. The
        // turn cannot make further progress on this token, but a fresh turn
        // mints a fresh one — surface the retriable banner so the registry
        // retries instead of presenting a partial tool row as success.
        providerLog.warn(
          safeProviderDiagnostic('codex', 'stdout', mcp.output),
          'Codex MCP tool hit a stale turn-token binding',
        );
        events.push({ type: 'error', error: codexTransientFailureMessage() });
        return { events, completed: false };
      }
      events.push({
        type: 'tool_executed',
        toolName: mcp.name,
        toolInput: mcp.input,
        toolOutput: mcp.output,
        isError: mcp.isError,
      });
      return { events, completed: false };
    }
  }
  if (event.type === 'item.completed' && item?.type === 'agent_message' && item.text) {
    const text = String(item.text);
    if (isCodexTurnTokenFailure(text)) {
      // The bridge error reached ChatGPT as tool-result text and the model is
      // narrating it instead of emitting `turn.failed` (e.g. "Step 2 failed —
      // turn token is invalid..."). End the turn here with the retriable
      // banner; the registry re-runs it with a fresh token.
      providerLog.warn(
        safeProviderDiagnostic('codex', 'stdout', text),
        'Codex turn hit a stale turn-token binding',
      );
      events.push({ type: 'error', error: codexTransientFailureMessage() });
      return { events, completed: true };
    }
    const extracted = extractKoryToolEnvelope(text, allowedToolNames);
    if (extracted.content) events.push({ type: 'content_delta', content: extracted.content });
    if (extracted.tool) {
      const toolCallId = `codex-kory-${randomUUID()}`;
      const input = JSON.stringify(extracted.tool.input);
      events.push({ type: 'tool_use_start', toolCallId, toolName: extracted.tool.name });
      events.push({
        type: 'tool_use_delta',
        toolCallId,
        toolName: extracted.tool.name,
        toolInput: input,
      });
      events.push({
        type: 'tool_use_stop',
        toolCallId,
        toolName: extracted.tool.name,
        toolInput: input,
      });
    }
  } else if (event.type === 'item.completed' && item?.type === 'reasoning') {
    const thinking = describeReasoningText(item);
    if (thinking) {
      events.push({
        type: 'thinking_delta',
        thinking,
        timeUnknown: true,
        reasoningKind: 'summary',
      });
    }
    // Codex emits the reasoning item only once it is complete, so the elapsed
    // time is not measurable — report the end without inventing a duration.
    events.push({ type: 'thinking_stop', timeUnknown: true });
  } else if (event.type === 'item.completed' && item?.type === 'command_execution') {
    events.push({
      type: 'tool_executed',
      toolName: recordedToolName(item) ?? 'command_execution',
      toolInput: JSON.stringify({ command: item.command ?? '' }),
      toolOutput: recordedToolOutput(item.aggregated_output ?? item.output ?? ''),
      isError: item.exit_code != null && item.exit_code !== 0,
    });
  } else if (
    event.type === 'item.completed' &&
    (item?.type === 'file_change' ||
      item?.type === 'web_search' ||
      item?.type === 'todo_list' ||
      item?.type === 'exec' ||
      item?.type === 'view' ||
      item?.type === 'edit')
  ) {
    // Native tool items with no dedicated branch. Previously these were
    // silently dropped, so the Thought narration described actions that had
    // no visible tool row — tool calls appeared to render as thinking.
    const native = describeNativeToolItem(recordedToolName(item) ?? String(item.type), item);
    events.push({
      type: 'tool_executed',
      toolName: native.toolName,
      toolInput: native.toolInput,
      toolOutput: native.toolOutput,
      isError: item.exit_code != null && item.exit_code !== 0,
    });
  } else if (event.type === 'turn.completed') {
    const usage = event.usage as Record<string, unknown> | undefined;
    const thinkingTokens = usage?.reasoning_output_tokens ?? usage?.reasoning_tokens;
    if (
      typeof usage?.input_tokens === 'number' ||
      typeof usage?.output_tokens === 'number' ||
      typeof thinkingTokens === 'number'
    ) {
      // turn.completed input_tokens is CUMULATIVE across every internal model
      // request the CLI made during this exec (like the cumulative token_count
      // records in the on-disk session log — see billing/cli-usage.ts, which
      // bills from per-request last_token_usage instead). It is billing
      // evidence, not the final live context occupancy: mapping it 1:1 onto
      // the meter produces impossible ratios (e.g. 860k used on a 285k
      // window). Keep the raw totals for billing, flag the occupancy as
      // estimated, and let the manager clamp it to the trusted window and
      // withhold it from the auto-compact trigger.
      events.push({
        type: 'usage_update',
        tokensIn: usage?.input_tokens as number | undefined,
        tokensOut: usage?.output_tokens as number | undefined,
        ...(typeof thinkingTokens === 'number' ? { thinkingTokens } : {}),
        estimated: true,
        usagePrecision: 'provider-reported',
        billingTokensIn: usage?.input_tokens as number | undefined,
        billingTokensOut: usage?.output_tokens as number | undefined,
        // Codex input_tokens already includes this cached prefix. Carry it as
        // explanatory metadata only; consumers must not add it a second time.
        tokensCacheRead:
          typeof usage?.cached_input_tokens === 'number' ? usage.cached_input_tokens : undefined,
        accountId,
      });
    }
    return { events, completed: true };
  } else if (event.type === 'turn.failed') {
    const raw =
      (event.error as { message?: string } | undefined)?.message ??
      (event.message as string | undefined) ??
      '';
    if (isCodexAuthFailure(raw)) {
      const diagnostic = safeProviderDiagnostic('codex', 'stdout', raw);
      events.push({ type: 'error', error: codexAuthFailureMessage(diagnostic) });
      return { events, completed: true };
    }
    if (isTransientCodexFailure(raw)) {
      // ChatGPT-side blip inside the CLI's own loop: honest banner, raw
      // detail stays in server logs only. The registry retries this.
      providerLog.warn(
        safeProviderDiagnostic('codex', 'stdout', raw),
        'Codex CLI hit a transient ChatGPT disconnect',
      );
      events.push({ type: 'error', error: codexTransientFailureMessage() });
      return { events, completed: true };
    }
    const diagnostic = safeProviderDiagnostic('codex', 'stdout', raw);
    events.push({ type: 'error', error: safeProviderFailureMessage('codex', diagnostic) });
    return { events, completed: true };
  } else if (event.type === 'error') {
    const raw = (event as { message?: string }).message ?? '';
    if (isCodexReconnectProgress(raw)) {
      // Interim CLI reconnect notice while the child is still running. Stay
      // silent and keep reading; the CLI emits turn.failed or exits nonzero
      // only when its own retry loop is truly spent.
      providerLog.debug(
        safeProviderDiagnostic('codex', 'stdout', raw),
        'Codex CLI reconnect progress',
      );
      return { events, completed: false };
    }
    if (isCodexAuthFailure(raw)) {
      const diagnostic = safeProviderDiagnostic('codex', 'stdout', raw);
      events.push({ type: 'error', error: codexAuthFailureMessage(diagnostic) });
      return { events, completed: false };
    }
    if (isTransientCodexFailure(raw)) {
      providerLog.warn(
        safeProviderDiagnostic('codex', 'stdout', raw),
        'Codex CLI hit a transient ChatGPT disconnect',
      );
      events.push({ type: 'error', error: codexTransientFailureMessage() });
      return { events, completed: false };
    }
    const diagnostic = safeProviderDiagnostic('codex', 'stdout', raw);
    events.push({ type: 'error', error: safeProviderFailureMessage('codex', diagnostic) });
  }
  return { events, completed: false };
}

/** Normalize completed app-server items through the same display/tool path as exec. */
export function codexAppItemEvents(
  item: Record<string, unknown>,
  allowedToolNames: readonly string[],
): ProviderEvent[] {
  const failed = item.status === 'failed' || item.status === 'declined' || item.success === false;
  const variants: Record<string, Record<string, unknown>> = {
    agentMessage: { type: 'agent_message' },
    reasoning: {
      type: 'reasoning',
      // Only Codex's human-readable summary is exposed. `content` may be raw reasoning.
      summary: Array.isArray(item.summary) ? item.summary.map((text: unknown) => ({ text })) : [],
    },
    commandExecution: {
      type: 'command_execution',
      aggregated_output: item.aggregatedOutput,
      exit_code: item.exitCode ?? (failed ? 1 : undefined),
    },
    mcpToolCall: { type: 'mcp_tool_call', is_error: failed },
    fileChange: { type: 'file_change', exit_code: failed ? 1 : undefined },
    webSearch: { type: 'web_search', exit_code: failed ? 1 : undefined },
    imageView: { type: 'view', exit_code: failed ? 1 : undefined },
    dynamicToolCall: {
      type: 'exec',
      name: item.tool,
      result: item.contentItems,
      exit_code: failed ? 1 : undefined,
    },
  };
  const fields = typeof item.type === 'string' ? variants[item.type] : undefined;
  return fields
    ? codexJsonEvents({ type: 'item.completed', item: { ...item, ...fields } }, allowedToolNames)
        .events
    : [];
}

function codexAppFailure(
  error: unknown,
  stderr: string,
  steeringAttempted: boolean,
  definitive: boolean,
): ProviderEvent {
  const raw = error instanceof CodexRpcError ? error.rpcMessage : error;
  const message = typeof raw === 'object' && raw && 'message' in raw ? raw.message : raw;
  if (isCodexAuthFailure(stderr) || isCodexAuthFailure(message)) {
    const diagnostic = safeProviderDiagnostic('codex', 'stderr', stderr || message);
    return {
      type: 'error',
      error: codexAuthFailureMessage({ ...diagnostic, category: 'authentication' }),
    };
  }
  const diagnostic = safeProviderDiagnostic('codex', 'stream', message ?? stderr);
  providerLog.warn(diagnostic, 'Codex app-server turn ended without a successful terminal status');
  if (steeringAttempted) {
    // Registry retries cannot replay a native correction or infer its effects.
    return {
      type: 'error',
      error: 'Codex CLI did not finish the turn. Review its output before retrying.',
      errorTransient: false,
    };
  }
  if (definitive && (isTransientCodexFailure(message) || isTransientCodexFailure(stderr))) {
    return { type: 'error', error: codexTransientFailureMessage() };
  }
  if (message === 'Codex CLI timed out and was stopped') {
    return {
      type: 'error',
      error: 'Codex CLI timed out and was stopped. Review its output before retrying.',
      errorTransient: false,
    };
  }
  return {
    type: 'error',
    error: 'Codex CLI did not report a successful terminal status.',
    errorTransient: false,
  };
}

export function codexAppMcpConfig(servers: readonly CliMcpServerConfig[]): Record<string, unknown> {
  return Object.fromEntries(
    servers.map((server) => [
      server.name,
      {
        command: server.command,
        args: server.args,
        env: server.env ?? {},
        startup_timeout_sec: 30,
        tool_timeout_sec: BRIDGE_EXECUTE_TIMEOUT_MS / 1000,
        ...(server.name === 'kory' && server.env?.KORY_BRIDGE_AUTH_FILE
          ? { default_tools_approval_mode: 'approve' }
          : {}),
      },
    ]),
  );
}

/** Emit the verified `--config service_tier="..."` override for a composer
 *  speed tier. When `advertised` is supplied, an unadvertised or stale tier
 *  produces no override; Off always omits the override so the CLI default
 *  applies. The retired boolean `fastMode` is normalized upstream to
 *  `speedTier` at the API boundary. */
export function codexSpeedTierArgs(
  speedTier: string | undefined,
  advertised?: readonly ModelSpeedTier[] | null,
): string[] {
  const cliValue = codexServiceTier(speedTier, advertised);
  return cliValue ? ['--config', `service_tier="${cliValue}"`] : [];
}

function codexServiceTier(
  speedTier: string | undefined,
  advertised?: readonly ModelSpeedTier[] | null,
): string | undefined {
  if (advertised) return resolveAdvertisedServiceTier(advertised, speedTier);
  return speedTier ? CODEX_CLI_SERVICE_TIER_BY_SPEED.get(speedTier) : undefined;
}

/** Forward the provider-level context-window override to Codex's own
 *  `model_context_window` config key. Codex clamps the value to each model's
 *  hard maximum. */
export function codexContextWindowArgs(contextWindow: number | undefined): string[] {
  const window = codexContextWindowValue(contextWindow);
  return window === undefined ? [] : ['--config', `model_context_window=${window}`];
}

function codexContextWindowValue(contextWindow: number | undefined): number | undefined {
  if (
    typeof contextWindow !== 'number' ||
    !Number.isSafeInteger(contextWindow) ||
    contextWindow < CODEX_CONTEXT_WINDOW_MIN
  ) {
    return undefined;
  }
  return contextWindow;
}

export function codexReasoningArgs(reasoningLevel: string | undefined): string[] {
  if (!reasoningLevel) return [];
  const args = ['--config', `model_reasoning_effort=${JSON.stringify(reasoningLevel)}`];
  if (!['none', 'off', 'disabled'].includes(reasoningLevel.toLowerCase())) {
    args.push(
      // Ask the official CLI for its safe reasoning summary. The CLI keeps
      // private chain-of-thought encrypted and emits only the summary.
      '--config',
      'model_reasoning_summary="detailed"',
    );
  }
  return args;
}

/** Build the text part of a Codex turn. Image bytes travel through Codex's
 * documented `--image` transport; the path in the prompt preserves the image's
 * place in multi-turn context and lets the CLI inspect it with native tools. */
export function buildCodexPrompt(...args: Parameters<typeof codexPromptParts>): string {
  return codexPromptParts(...args).exec;
}

function codexPromptParts(
  systemPrompt: string | undefined,
  messages: ProviderMessage[],
  tools: StreamRequest['tools'],
  harnessRole: StreamRequest['harnessRole'],
  attachments: Pick<CliAttachmentScope, 'renderContent'>,
  contextWindow?: number,
) {
  const turns = messages
    .filter((message) => message.role !== 'system')
    .map((message) => {
      const text = attachments.renderContent(message.content).trim();
      if (!text) return '';
      const label =
        message.role === 'assistant'
          ? 'Assistant'
          : message.role === 'tool'
            ? 'Tool result'
            : 'User';
      return `${label}: ${text}`;
    })
    .filter(Boolean);
  // Use the CodexCliBridge to build the harness note + tool whitelist
  // consistently with the other CLI providers (Phase 1 deep-integration).
  // The <KORY_TOOL_CALL> envelope protocol stays as the bridge mechanism.
  const codexBridge = getCliBridge('codex');
  const bridgeConfig = codexBridge?.buildAgentConfig({
    provider: 'codex',
    role: harnessRole ?? 'manager',
    sandbox: undefined,
    workingDirectory: process.cwd(),
    systemPrompt: systemPrompt ?? '',
    tools: tools ?? [],
  });
  const harnessNote =
    bridgeConfig?.systemInstructions?.[1] ??
    'You are running inside Koryphaios. Follow its supplied instructions and finish every turn with a concise user-facing answer. Do not delegate to native subagents or leave background tasks awaiting a later notification.';
  const allowedToolNames = tools?.map((tool) => tool.name) ?? [];
  const toolProtocol = tools?.length
    ? [
        'Use the Kory MCP tools when available. Only if the bridge is unavailable, request one fallback tool by emitting exactly one final line and nothing after it:',
        `${KORY_TOOL_OPEN}{"name":"tool_name","input":{}}${KORY_TOOL_CLOSE}`,
        `Allowed fallback tools: ${allowedToolNames.join(', ')}. Wait for the tool result before claiming success. Never repeat a completed MCP call through the fallback.`,
      ].join('\n')
    : '';
  // Render attachments once. The one-shot CLI flattens instructions into
  // stdin. The app server carries instructions in developerInstructions and
  // only the conversation in turn/start.
  const instructions = [systemPrompt?.trim(), harnessNote].filter(Boolean).join('\n\n');
  const headerText = [instructions, toolProtocol].filter(Boolean).join('\n\n');
  const assemble = (kept: string[]) => {
    const history = kept.join('\n\n');
    return {
      history,
      developerInstructions: [
        instructions,
        tools?.length
          ? 'Use the available Kory MCP tools directly. Do not print tool calls or repeat them as text. If a tool is unavailable, report the limitation.'
          : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      exec: [headerText, history].filter(Boolean).join('\n\n'),
    };
  };
  if (!contextWindow || !Number.isFinite(contextWindow) || contextWindow < 16_000) {
    return assemble(turns);
  }
  const standingOverheadTokens = Math.min(
    48_000,
    Math.max(8_000, Math.floor(contextWindow * 0.25)),
  );
  const inputBudgetTokens = Math.max(2_000, contextWindow - standingOverheadTokens - 8_192);
  const inputBudgetChars = inputBudgetTokens * 4;
  // Preserve the newest request even if an estimate exceeds the budget.
  // Only the provider can determine whether that request actually fits.
  let remaining = inputBudgetChars - headerText.length;
  const keptTurns: string[] = [];
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index]!;
    const cost = turn.length + 2;
    if (cost > remaining && keptTurns.length) break;
    keptTurns.unshift(turn);
    remaining -= cost;
  }
  if (keptTurns.length === turns.length) return assemble(keptTurns);
  const elided = turns.length - keptTurns.length;
  const marker =
    `[Koryphaios] ${elided} earlier message${elided === 1 ? '' : 's'} omitted to fit ` +
    'the Codex context window. Ask for a specific earlier detail if you need it again.';
  const prompt = assemble([marker, ...keptTurns]);
  providerLog.warn(
    { provider: 'codex', elided, kept: keptTurns.length, contextWindow },
    'Codex prompt exceeded the model window; oldest turns elided',
  );
  return prompt;
}

/** Build the official Codex image flags without ever putting image bytes in
 * argv. The paths point to per-turn 0600 private artifacts. */
export function codexImageArgs(attachments: Pick<CliAttachmentScope, 'artifacts'>): string[] {
  return attachments.artifacts.flatMap((artifact) => ['--image', artifact.path]);
}

function resolveCliModel(modelId: string, models: ModelDef[]): string {
  const match = models.find((model) => model.id === modelId || model.apiModelId === modelId);
  return match?.apiModelId ?? modelId;
}

export class CodexCliProvider implements Provider {
  readonly imageInputTransport = 'native' as const;
  readonly name = 'codex' as const;
  private nativeLifecycleAvailable = false;

  /** The app-server path observes a turn identity, confirmed input, and a
   *  terminal status. Legacy exec remains available with no input channel. */
  readonly lifecycle: ProviderLifecycle = {
    capabilities: (): LifecycleCapabilities => {
      const native =
        this.nativeLifecycleAvailable && process.env.KORY_DISABLE_CODEX_APP_SERVER !== '1';
      return {
        version: 1,
        interrupt: native,
        resume: false,
        resumeAfterRestart: false,
        steerInFlight: native,
        rollback: false,
        fork: false,
        terminalStatusQuality: native ? 'strong' : 'weak',
      };
    },
    resumeHandle: () => null,
  };
  private models: ModelDef[] = [];
  private cliCache: Map<string, CodexCliModelMeta> | null = null;
  private modelsAt = 0;
  private refreshInFlight: Promise<ModelDef[]> | null = null;
  private accountByModelId = new Map<string, DiscoveredCliAccount>();
  private modelDiscoveryError: string | undefined;

  // spawnChild is the process seam: production uses node's spawn; replay tests
  // inject a recorded-transcript process (see providers/replay/).
  // profileHome is the account-discovery seam: os.homedir() is fixed at process
  // start in Bun, so tests that sandbox HOME must pass their home explicitly.
  constructor(
    readonly config: ProviderConfig,
    private readonly spawnChild: typeof spawn = spawn,
    private readonly profileHome: string = homedir(),
    private readonly codexHomeForProfile = getKoryphaiosCodexHome,
  ) {
    if (this.isAvailable()) laneRun('codex.model-refresh', () => this.refreshModels());
  }

  isAvailable(): boolean {
    return !this.config.disabled && !!whichBinary('codex') && this.accounts().length > 0;
  }

  private accounts(): DiscoveredCliAccount[] {
    // Expiry decoded from a cached JWT is only a hint. The official CLI owns
    // refresh and can still have a valid session, so do not hide a discovered
    // profile before the CLI itself gets a chance to report its model list.
    const discovered: DiscoveredCliAccount[] = listAllCliAccounts('codex', this.profileHome)
      .filter((account) => account.configDir && account.authFile)
      .map((account) => ({ ...account, profileDir: account.configDir }));
    const selectedOrder = this.config.fallbackOrder ?? [];
    if (selectedOrder.length === 0) return discovered;

    const byId = new Map(discovered.map((account) => [account.id, account]));
    // Once the user has selected profiles, only those profiles may be used;
    // their saved order is the stable priority for model discovery and runs.
    return selectedOrder
      .map((id) => byId.get(id))
      .filter((account): account is DiscoveredCliAccount => !!account);
  }

  isModelCatalogAuthoritative(): boolean {
    return true;
  }

  listModels(): ModelDef[] {
    if (!this.isAvailable()) return [];
    if (Date.now() - this.modelsAt > CODEX_MODELS_CACHE_MS) {
      if (!this.refreshInFlight) laneRun('codex.model-refresh', () => this.refreshModels());
      return [];
    }
    return applyCodexContextWindowOverride(this.models, this.config.contextWindow, this.cliCache);
  }

  contextWindowControl(): ProviderContextWindowControl | undefined {
    return codexContextWindowControl(this.cliCache, this.models);
  }

  getModelDiscoveryError(): string | undefined {
    return this.modelDiscoveryError;
  }

  async refreshModels(): Promise<ModelDef[]> {
    if (this.refreshInFlight) return this.refreshInFlight;
    const binary = whichBinary('codex');
    const accounts = this.accounts();
    if (!binary || accounts.length === 0) {
      this.models = [];
      this.accountByModelId.clear();
      this.modelsAt = 0;
      this.cliCache = null;
      this.modelDiscoveryError = !binary
        ? 'Codex CLI was not found on PATH. Install `codex` and reconnect.'
        : 'Codex CLI is not signed in. Run `codex login` and reconnect.';
      return [];
    }
    this.refreshInFlight = Promise.allSettled(
      accounts.map(async (account) => ({
        account,
        models: await queryCliModels(binary, account, this.spawnChild),
      })),
    )
      .then((results) => {
        const accountByModelId = new Map<string, DiscoveredCliAccount>();
        const failures: string[] = [];
        const models = results.flatMap((result) => {
          if (result.status === 'rejected') {
            const diagnostic = safeProviderDiagnostic('codex', 'stdout', result.reason);
            providerLog.warn(diagnostic, 'Could not load models for one Codex CLI account');
            failures.push(safeProviderFailureMessage('codex', diagnostic));
            return [];
          }
          return result.value.models
            .map((model) => codexCliModelDefinition(model, result.value.account))
            .filter((model): model is ModelDef => !!model)
            .map((model) => {
              accountByModelId.set(model.id, result.value.account);
              return model;
            });
        });
        this.accountByModelId = accountByModelId;
        // Stamp each model with the real context window the Codex CLI wrote
        // into its own on-disk cache (~/.codex/models_cache.json). The live
        // `model/list` JSON-RPC response deliberately omits this metadata; the
        // cache is the only authoritative source the running CLI exposes.
        refreshModelsDevCache();
        const cliCache = readAllCodexModelsCaches(accounts.map((account) => account.profileDir));
        const enriched = enrichCodexModelsWithCliCache(models, cliCache);
        this.cliCache = cliCache;
        this.models = applyModelsDevMetadata('codex', enriched);
        this.modelsAt = Date.now();
        this.modelDiscoveryError =
          models.length > 0
            ? undefined
            : failures.length > 0
              ? `Codex CLI model discovery failed: ${failures.join('; ').slice(0, 500)}`
              : 'Codex CLI reported no models for the signed-in account.';
        providerLog.info(
          {
            provider: 'codex',
            models: models.map((model) => ({
              model: model.apiModelId,
              account: this.accountByModelId.get(model.id)?.label,
            })),
          },
          'Loaded provider-reported Codex CLI models',
        );
        return this.listModels();
      })
      .finally(() => {
        this.refreshInFlight = null;
      });
    return this.refreshInFlight;
  }

  async *streamResponse(request: StreamRequest): AsyncGenerator<ProviderEvent> {
    if (request.signal?.aborted) return;
    const binary = whichBinary('codex');
    if (!binary) {
      yield {
        type: 'error',
        error: 'Codex CLI was not found on PATH. Install `codex`, then reconnect.',
      };
      return;
    }
    // A scoped picker id is an entitlement claim for exactly one profile.
    // Never hand the opaque handle to the CLI or change to another login.
    const scopedModel = request.model.startsWith('codex-account:');
    if (
      scopedModel &&
      (!this.modelsAt || Date.now() - this.modelsAt > CODEX_MODELS_CACHE_MS || this.refreshInFlight)
    ) {
      await this.refreshModels();
    }
    const picked = this.accountByModelId.get(request.model);
    const requestedAccountId = request.accountId ?? this.config.activeAccountId ?? picked?.id;
    const requestedAccount = requestedAccountId
      ? resolveCliAccountById('codex', requestedAccountId, this.profileHome)
      : null;
    if (
      (requestedAccountId && !requestedAccount) ||
      (requestedAccount && (!requestedAccount.configDir || !requestedAccount.authFile)) ||
      (requestedAccountId &&
        this.config.fallbackOrder?.length &&
        !this.config.fallbackOrder.includes(requestedAccountId)) ||
      (scopedModel && (!picked || picked.id !== requestedAccountId))
    ) {
      yield {
        type: 'error',
        error:
          'The selected Codex model or account is unavailable. Refresh Codex and choose a model for this account.',
        errorTransient: false,
      };
      return;
    }
    const account =
      (requestedAccount ? { ...requestedAccount, profileDir: requestedAccount.configDir } : null) ??
      this.accountByModelId.get(request.model) ??
      this.accounts()[0];
    if (!account) {
      yield {
        type: 'error',
        error: 'Codex CLI is not signed in. Run `codex login` in your terminal, then reconnect.',
      };
      return;
    }

    const reported = this.models.filter((model) => model.accountId === account.id);
    if (
      reported.length &&
      !reported.some((model) => model.id === request.model || model.apiModelId === request.model)
    ) {
      yield {
        type: 'error',
        error: 'The selected model is not offered by this Codex account. Refresh its model list.',
        errorTransient: false,
      };
      return;
    }
    const researchOnly = request.capabilityProfile === 'research-only';
    const attachmentScope = createCliAttachmentScope(request.sessionId);
    const effectiveModels = this.listModels();
    const prompt = codexPromptParts(
      request.systemPrompt,
      request.messages,
      request.tools,
      request.harnessRole,
      attachmentScope,
      effectiveModels.find((m) => m.id === request.model || m.apiModelId === request.model)
        ?.contextWindow,
    );
    const codexBridge = getCliBridge('codex');
    const bridgeGrantLease =
      !researchOnly && request.sessionId
        ? createKoryBridgeGrantLease(request.sessionId, request.harnessRole ?? 'manager')
        : undefined;
    const bridgeCtx = {
      provider: 'codex' as const,
      role: request.harnessRole ?? 'manager',
      sandbox: request.sandbox,
      workingDirectory: request.workingDirectory?.trim() || process.cwd(),
      sessionId: request.sessionId,
      systemPrompt: request.systemPrompt ?? '',
      tools: request.tools ?? [],
      bridgeGrantLease,
    };
    const cliModel = resolveCliModel(request.model, effectiveModels);
    const speedModel = effectiveModels.find(
      (m) =>
        (m.id === request.model || m.apiModelId === cliModel) &&
        (!m.accountId || m.accountId === account.id),
    );
    let researchRoot: string | undefined;
    let jail: ReturnType<typeof buildSoftJail> | undefined;
    let profilePath: string | undefined;
    try {
      const codexHome = this.codexHomeForProfile(account.profileDir);
      const mcpConfigs = researchOnly ? [] : (codexBridge?.buildMcpConfig(bridgeCtx) ?? []);
      if (
        !researchOnly &&
        bridgeCtx.sessionId &&
        mcpConfigs.length === 0 &&
        !resolveKoryBridgeScript()
      ) {
        yield { type: 'error', error: koryBridgeUnavailableError('codex') };
        return;
      }
      if (researchOnly) researchRoot = mkdtempSync(join(tmpdir(), 'kory-web-research-codex-'));
      const cwd = researchRoot ?? bridgeCtx.workingDirectory;
      const baseEnv = buildProviderCliEnv('codex', {
        CODEX_HOME: codexHome,
        HOME: codexHome,
        USERPROFILE: codexHome,
      });
      const attachmentPaths = attachmentScope.artifacts.map((artifact) => artifact.path);
      if (request.sandbox) {
        const attachmentDirectories = attachmentScope.artifacts.map(
          (artifact) => artifact.directory,
        );
        jail = buildSoftJail(baseEnv, [codexHome, ...attachmentDirectories], {}, request.sessionId);
      }
      const env = jail?.env ?? baseEnv;
      if (
        !researchOnly &&
        !request.nativeToolsDisabled &&
        request.onSteeringReady &&
        process.env.KORY_DISABLE_CODEX_APP_SERVER !== '1'
      ) {
        const serviceTier = codexServiceTier(request.speedTier, speedModel?.speedTiers ?? []);
        const contextWindow = codexContextWindowValue(this.config.contextWindow);
        const effort = request.reasoningLevel;
        const allowedToolNames = (request.tools ?? []).map((tool) => tool.name);
        const options: CodexAppTurnOptions = {
          binary,
          codexHome,
          cwd,
          env,
          spawnChild: this.spawnChild,
          sessionId: request.sessionId,
          signal: request.signal,
          idleMs: codexIdleMs(),
          ceilingMs: codexIdleMs() * CODEX_CEILING_FACTOR,
          threadOptions: {
            model: cliModel,
            ...(serviceTier ? { serviceTier } : {}),
            developerInstructions: prompt.developerInstructions,
            config: {
              mcp_servers: codexAppMcpConfig(mcpConfigs),
              ...(contextWindow === undefined ? {} : { model_context_window: contextWindow }),
            },
          },
          turnOptions: {
            input: [
              { type: 'text', text: prompt.history, text_elements: [] },
              ...attachmentPaths.map((path) => ({ type: 'localImage', path })),
            ],
            ...(effort ? { effort } : {}),
            ...(effort && !['none', 'off', 'disabled'].includes(effort.toLowerCase())
              ? { summary: 'detailed' }
              : {}),
          },
          onSteeringReady: request.onSteeringReady,
          onNativeReady: () => {
            this.nativeLifecycleAvailable = true;
          },
          completedItem: (item) => codexAppItemEvents(item, allowedToolNames),
          usage: (usage) =>
            codexJsonEvents(
              {
                type: 'turn.completed',
                usage: {
                  input_tokens: usage.inputTokens,
                  output_tokens: usage.outputTokens,
                  cached_input_tokens: usage.cachedInputTokens,
                  reasoning_output_tokens: usage.reasoningOutputTokens,
                },
              },
              allowedToolNames,
              account.id,
            ).events,
          failure: codexAppFailure,
        };
        if (yield* streamCodexAppTurn(options)) return;
        this.nativeLifecycleAvailable = false;
      }
      if (request.signal?.aborted) return;
      request.onSteeringReady?.(null);

      // The fallback still uses the CLI's exec-scoped profile. Give every
      // invocation its own immutable grant/config, even for the same account.
      let profile: string | undefined;
      if (mcpConfigs.length > 0) {
        profile = `kory-${randomUUID()}`;
        profilePath = join(codexHome, `${profile}.config.toml`);
        writeManagedCliFile(profilePath, serializeCodexMcpProfile(mcpConfigs));
      }
      yield* this.streamExec(request, {
        binary,
        cwd,
        env,
        prompt: prompt.exec,
        cliModel,
        researchOnly,
        profile,
        accountId: account.id,
        speedTiers: speedModel?.speedTiers,
        attachmentScope,
        bridgeGrantLease,
      });
    } finally {
      bridgeGrantLease?.cleanup();
      attachmentScope.cleanup();
      jail?.cleanup();
      if (profilePath) rmSync(profilePath, { force: true });
      if (researchRoot) discardTree(researchRoot);
    }
  }

  private async *streamExec(
    request: StreamRequest,
    input: {
      binary: string;
      cwd: string;
      env: NodeJS.ProcessEnv;
      prompt: string;
      cliModel: string;
      accountId: string;
      researchOnly: boolean;
      profile?: string;
      speedTiers?: readonly ModelSpeedTier[];
      attachmentScope: CliAttachmentScope;
      bridgeGrantLease?: ReturnType<typeof createKoryBridgeGrantLease>;
    },
  ): AsyncGenerator<ProviderEvent> {
    const {
      binary,
      cwd,
      env,
      prompt,
      cliModel,
      researchOnly,
      profile,
      attachmentScope,
      bridgeGrantLease,
    } = input;
    const args = [
      '--ask-for-approval',
      'never',
      // MCP and the empty-servers override are mutually exclusive: the kory
      // profile carries the real server list, otherwise keep third-party
      // servers (and their credentials) out of Koryphaios turns entirely.
      ...(profile ? [] : ['--config', 'mcp_servers={}']),
      ...(researchOnly ? ['--search'] : []),
      'exec',
      '--json',
      // --profile is exec-scoped: it must come after `exec`.
      ...(profile ? ['--profile', profile] : []),
      '--ephemeral',
      '--skip-git-repo-check',
      '--color',
      'never',
      '--sandbox',
      'read-only',
      '--model',
      cliModel,
      // Only forward a speed tier advertised by the selected model and
      // account. Do not use reasoning effort as a fake substitute: it changes
      // model work rather than requesting the supported accelerated tier.
      ...codexSpeedTierArgs(request.speedTier, input.speedTiers ?? []),
      ...codexReasoningArgs(request.reasoningLevel),
      ...codexContextWindowArgs(this.config.contextWindow),
      // With no positional prompt, exec reads stdin. A trailing dash after
      // the variadic image flag can be interpreted as another image path.
      ...codexImageArgs(attachmentScope),
    ];
    // Deliberately NO wrapCommand() (Seatbelt/bwrap) here. Codex self-sandboxes
    // its native tools (see --sandbox read-only below) and OS jails cannot
    // nest: an outer jail breaks codex's own tool sandbox with
    // "sandbox-exec: sandbox_apply: Operation not permitted", degrading every
    // turn that touches files or shell. Soft-jail env isolation (above) plus
    // codex's own sandbox and approval policy remain in force — the same
    // containment the standalone CLI has.
    const wrapped = { command: binary, args };
    assertPrivateValuesAbsentFromArgv(wrapped.args, [prompt, request.systemPrompt]);
    const child = spawnWithPrivateArtifactCleanup(
      () =>
        this.spawnChild(wrapped.command, wrapped.args, {
          cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          env,
          // POSIX process-group leader so terminateChildProcess's
          // negative-pid signal reaches CLI grandchildren (MCP servers, tool
          // subprocesses) too. No detached mode on Windows.
          detached: isUnix(),
        }),
      [...attachmentScope.artifacts],
    );
    bridgeGrantLease?.bindToChild(child);
    writePrivatePromptToStdin(child, prompt);
    let stderr = '';
    let stdoutBuffer = '';
    const decoder = new StringDecoder('utf8');
    let completed = false;
    let reconnectProgress: string | undefined;
    let streamFrameFailure: unknown;
    // Terminal turn.failure events are held until the process exits: stderr
    // (e.g. an expired-refresh-token report) is better evidence than a
    // transient-looking turn.failed message, and the registry retries the
    // first transient error it sees — so a transient banner must not be
    // yielded before stderr can contradict it.
    let pendingTurnFailure: ProviderEvent[] | null = null;
    const allowedToolNames = (request.tools ?? []).map((tool) => tool.name);
    const queue: ProviderEvent[] = [];
    let resolveWaiter: (() => void) | null = null;
    let exited = false;
    let exitCode = 0;
    const wake = () => {
      resolveWaiter?.();
      resolveWaiter = null;
    };
    // A SIGTERM-resistant child must not hold the turn open: termination runs
    // in parallel (SIGTERM → grace → SIGKILL via terminateChildProcess) while
    // the drain loop below exits on the flag — the generator ends promptly
    // even if the 'close' event never arrives to wake it.
    let termination: Promise<void> | undefined;
    const requestTermination = () => {
      if (termination) return;
      termination = terminateChildProcess(child, {
        label: 'codex',
        graceMs: 500,
        reapTimeoutMs: 500,
      });
      wake();
    };
    const onAbort = () => requestTermination();
    request.signal?.addEventListener('abort', onAbort, { once: true });
    if (request.signal?.aborted) onAbort();
    // Items the CLI started and has not completed. A command or tool call that
    // runs for minutes prints nothing, which is not a hung turn.
    const openItems = new Set<string>();
    let timedOut = false;
    const timeout = idleTurnTimeout(
      request.sessionId,
      codexIdleMs(),
      () => {
        timedOut = true;
        requestTermination();
      },
      {
        deferWhile: () => openItems.size > 0,
        ceilingMs: codexIdleMs() * CODEX_CEILING_FACTOR,
        ceilingDeferWhile: () => openItems.size > 0,
      },
    );

    child.stderr.on('data', (chunk: Buffer) => (stderr = appendPrivateDiagnostic(stderr, chunk)));
    const consumeLine = (line: string) => {
      if (!line.trim()) return;
      // A complete JSONL line is progress, even when it carries no visible
      // event (e.g. thread.started, reconnect notices the CLI retries).
      timeout.reset();
      try {
        const event = JSON.parse(line) as Record<string, unknown>;
        trackCodexOpenItem(openItems, event);
        // Remember interim reconnect notices: if the child finally exits
        // nonzero without a matching stderr line, the retry class is still
        // transient rather than an auth/config failure.
        if (
          event.type === 'error' &&
          typeof event.message === 'string' &&
          isCodexReconnectProgress(event.message)
        ) {
          reconnectProgress = event.message;
        }
        const translated = codexJsonEvents(event, allowedToolNames, input.accountId);
        if (translated.completed && translated.events.some((item) => item.type === 'error')) {
          pendingTurnFailure = translated.events;
        } else {
          queue.push(...translated.events);
        }
        if (translated.completed) completed = true;
        wake();
      } catch {
        // Codex's JSON mode is JSONL; ignore a malformed partial line.
        providerLog.debug(
          safeProviderDiagnostic('codex', 'stdout', line),
          'Codex CLI skipping malformed JSONL partial line',
        );
      }
    };
    child.stdout.on('data', (chunk: Buffer) => {
      // No re-arm on raw chunks: partial bytes stay buffered in
      // stdoutBuffer until a newline completes the JSONL frame, and only
      // consumeLine (below) re-arms the idle clock. A child drip-feeding
      // newline-less bytes must not defeat the timeout forever.
      if (streamFrameFailure) return;
      try {
        const bounded = appendBoundedProviderFrames(stdoutBuffer, decoder.write(chunk));
        stdoutBuffer = bounded.remainder;
        for (const line of bounded.frames) consumeLine(line);
      } catch (error) {
        streamFrameFailure = error;
        requestTermination();
      }
    });

    child.once('error', () => {
      exitCode = -1;
      exited = true;
      wake();
    });
    child.once('close', (code) => {
      exitCode = code ?? -1;
      exited = true;
      wake();
    });

    try {
      // Drain Codex's JSONL while the CLI is still running. Waiting for process
      // exit here used to buffer every reasoning, tool, and answer event behind
      // the misleading "Analyzing request..." row for the entire turn.
      while ((!exited || queue.length > 0) && !termination) {
        if (queue.length > 0) {
          yield queue.shift()!;
          continue;
        }
        await new Promise<void>((resolve) => {
          if (queue.length > 0 || exited || termination) {
            resolve();
            return;
          }
          resolveWaiter = resolve;
          // A stdout/exit/termination callback can land between the first check
          // and installing the waiter. Recheck to avoid waiting for a later event.
          if (queue.length > 0 || exited || termination) wake();
        });
      }
      timeout.clear();
      request.signal?.removeEventListener('abort', onAbort);
      if (streamFrameFailure) {
        const diagnostic = safeProviderDiagnostic('codex', 'stdout', streamFrameFailure);
        providerLog.warn(diagnostic, 'Codex CLI stream exceeded the structural limit');
        yield { type: 'error', error: safeProviderFailureMessage('codex', diagnostic) };
        return;
      }
      consumeLine(stdoutBuffer + decoder.end());
      while (queue.length) yield queue.shift()!;
      if (request.signal?.aborted) return;
      // The idle/ceiling timeout killed the child: surface a transient
      // error instead of synthesizing a successful complete from the
      // SIGTERM exit (same guard as cursor/qoder/hermes/codebuddy). The
      // remembered reconnect class decides transience when present.
      if (timedOut) {
        if (reconnectProgress !== undefined && isTransientCodexFailure(reconnectProgress)) {
          yield { type: 'error', error: codexTransientFailureMessage() };
        } else {
          yield {
            type: 'error',
            error: 'Codex CLI timed out and was stopped. Try again.',
            errorTransient: true,
          };
        }
        return;
      }
      if (exitCode !== 0) {
        const diagnostic = safeProviderDiagnostic('codex', 'stderr', stderr, { exitCode });
        providerLog.warn(diagnostic, 'Codex CLI exited unsuccessfully');
        // Auth evidence on stderr wins over any transient-looking turn event:
        // an expired refresh token must fail closed with the login hint, not
        // retry as a ChatGPT blip. Marker text like "refresh token was already
        // used" does not classify as authentication on its own, so pin the
        // category the CLI's own auth markers identify.
        if (isCodexAuthFailure(stderr)) {
          yield {
            type: 'error',
            error: codexAuthFailureMessage({ ...diagnostic, category: 'authentication' }),
          };
          return;
        }
        if (pendingTurnFailure) {
          yield* pendingTurnFailure as ProviderEvent[];
          return;
        }
        if (
          isTransientCodexFailure(stderr) ||
          (reconnectProgress !== undefined && isTransientCodexFailure(reconnectProgress))
        ) {
          // The CLI's own retry loop (e.g. "Reconnecting... 1/5") exhausted on
          // a ChatGPT-side blip. Honest banner without the raw stderr; the
          // registry retries this before it ever becomes a terminal error.
          yield { type: 'error', error: codexTransientFailureMessage() };
          return;
        }
        yield { type: 'error', error: codexAuthFailureMessage(diagnostic) };
        return;
      }
      if (pendingTurnFailure) {
        if (isCodexAuthFailure(stderr)) {
          const diagnostic = safeProviderDiagnostic('codex', 'stderr', stderr, { exitCode });
          yield {
            type: 'error',
            error: codexAuthFailureMessage({ ...diagnostic, category: 'authentication' }),
          };
          return;
        }
        yield* pendingTurnFailure as ProviderEvent[];
        return;
      }
      if (!completed) {
        providerLog.warn({ provider: 'codex' }, 'Codex CLI exited without a turn.completed event');
        yield {
          type: 'error',
          error: 'Codex CLI did not report a successful terminal status.',
          errorTransient: false,
        };
        return;
      }
      yield { type: 'complete', finishReason: 'end_turn' };
    } finally {
      timeout.clear();
      request.signal?.removeEventListener('abort', onAbort);
      // A consumer that stops early (same-model retry, abort, duplicate error)
      // must not leave the CLI and its MCP children running in the background.
      if (!exited && !termination) requestTermination();
      if (termination) await termination;
    }
  }
}
