/**
 * Freebuff's supported free-tier surface is its OpenTUI, not @codebuff/sdk.
 * This adapter drives that real TUI through tmux (a real PTY), gives it a
 * disposable checkout, and installs Kory's authenticated MCP bridge in the
 * project-local .agents/mcp.json understood by Freebuff.
 *
 * Freebuff does not expose a native-tool deny switch. Consequently the OS
 * sandbox is mandatory: native tools can affect only the disposable checkout;
 * the real Kory session workspace is reachable exclusively through MCP and
 * ToolRegistry/permission-policy.ts.
 */

import type { FreebuffBalance, ModelDef, ProviderConfig } from '@koryphaios/shared';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { materializeFreebuffCredentials } from './freebuff-credentials';
import { basename, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { isTransientStreamErrorText } from './provider-diagnostics';
import { providerLog } from '../logger';
import { laneRun } from '../runtime/lanes';
import { getCatalogRefreshScheduler } from './catalog-refresh';
import { FreebuffPicker, type FreebuffCatalogRead } from './freebuff-picker';
import {
  createFreebuffTurnRuntime,
  forceFreebuffRuntimeUpdate,
  getFreebuffRuntimeStatus,
  getFreebuffRuntimeCatalog,
  refreshFreebuffRuntimeStatus,
  scheduleFreebuffRuntimeUpdate,
  captureNativeFreebuffArtifact,
  sameNativeFreebuffArtifact,
  type NativeFreebuffArtifact,
} from './freebuff-runtime';
import { compareFreebuffVersions, FREEBUFF_MIN_RUNTIME_VERSION } from './freebuff-runtime-version';
import { FreebuffBridgePreparationError, prepareFreebuffBridge } from './freebuff-bridge-runtime';
import { createKoryBridgeGrantLease } from './bridge-grant';
import { buildProviderCliEnv } from './cli-environment';
import { getCliBridge, FREEBUFF_PTY_HARNESS_NOTE } from './cli-bridges';
import { serializeKoryMcpServers } from './kory-cli-mcp-config';
import { ensureManagedCliDirectory, writeManagedCliFile } from './managed-cli-storage';
import { createGenericModel } from './models';
import { discoverFreebuffAccounts, freebuffConfigDir, type FreebuffAccount } from './auth-utils';
import {
  discoverFreebuffBundledCatalog,
  buildFreebuffTurnSettings,
  freebuffSelectedModelFromLogRow,
  FREEBUFF_CLI_DEFAULT_MODEL_ID,
  type FreebuffBundledCatalog,
} from './freebuff-bundled-catalog';
import {
  freebuffLegacyModelDigest,
  getFreebuffModelCatalog,
  recordFreebuffCatalogMetadata,
} from './freebuff-model-catalog';
export { freebuffLegacyModelDigest };
import {
  getFreebuffAccountSnapshot,
  peekFreebuffAccountSnapshot,
  type FreebuffAccountSnapshot,
} from './freebuff-account';
import type { FreebuffModelLimit } from '@koryphaios/shared';
import {
  acquireFreebuffSessionSlot,
  FreebuffSessionSlotError,
  peekFreebuffSessionSlot,
  type FreebuffSessionSlotHolderInfo,
  type FreebuffSessionSlotRequest,
} from './freebuff-session-slots';
import type { Provider, ProviderEvent, ProviderMessage, StreamRequest } from './types';
import { userConfirmedImageInput } from './attachment-admission';
import { activeElapsedMs, stallCompensationNote } from '../runtime/host-clock';
import { codebuffToolResult } from './codebuff-tool-result';
import { recordedToolIdentity, recordedToolInput, recordedToolName } from './recorded-tool';
import { FreebuffReasoningTracker, readFreebuffChatBlocks } from './freebuff-reasoning';
import { executableSuffixes, findOnPath } from '../runtime/platform';
import { discardTree } from '../runtime/discard-tree';

const ACCOUNT_PREFIX = 'freebuff-account:';
/** Silence budget for a running turn, matching every other CLI harness: a turn
 * that produces no log rows, no live output and has no open tool call for this
 * long is hung, not working. Queue waits and open tools defer it (below). */
const FREEBUFF_TURN_IDLE_TIMEOUT_MS = 300_000;
/** Allow the CLI's own retry to settle after a root request reports an error.
 * Some exits never write the matching main-prompt terminal row. */
const FREEBUFF_UPSTREAM_ERROR_GRACE_MS = 30_000;
/** Total bound on legitimate queue waits: the per-account live-session slot and
 * the server-side waiting room. Both are real queues behind work that can take
 * minutes, so the bound is generous, but neither may park a turn forever: an
 * unbounded wait previously outlived the manager's idle abort and surfaced as
 * an opaque thirty-minute stream timeout instead of an actionable error. */
const FREEBUFF_QUEUE_WAIT_TIMEOUT_MS = 30 * 60_000;
/** How often a queued or slot-waiting state is re-emitted. Each emission resets
 * the manager's stream idle clock, so a legitimate queue wait stays alive and
 * visible instead of dying silently at that outer deadline. */
const FREEBUFF_WAITING_HEARTBEAT_MS = 60_000;
/** Restarts in a row that may end without any output before giving up. */
const MAX_BARREN_SESSION_RESTARTS = 3;
/** Hard ceiling on combined session-restart + connection-retry attempts per turn.
 *  Prevents an infinite loop when partial output keeps resetting the barren
 *  counter while the upstream connection stays unstable. */
const MAX_TOTAL_RECOVERY_ATTEMPTS = 5;
/** Fresh attempts after the CLI exhausts its own retries on a dropped stream. */
const MAX_CONNECTION_RETRIES = 2;
/** How often the running step's chat file is polled for live text. The CLI
 *  saves it every few seconds; reading faster only repeats the same content. */
const FREEBUFF_LIVE_POLL_MS = 700;
const FREEBUFF_CONNECTION_LOST =
  /could not confirm that the provider finished|connection-level error/i;
const FREEBUFF_CONTINUATION_CHARS = 60_000;
/** The installed Freebuff CLI refuses any new message whose own estimate is
 *  over Math.min(128000, model max context length) with "The new message is
 *  too large. Send a smaller excerpt or attach a file instead." Koryphaios
 *  pastes its system prompt and history as one new message, so the budget
 *  must respect that cap even when the model window is larger. */
const FREEBUFF_MAX_NEW_MESSAGE_TOKENS = 128_000;
/** The CLI's own message estimator counts one token per ~3 ASCII UTF-16 units
 *  and gives every extra UTF-8 byte three units of weight. Budget against
 *  that estimator, not a prose chars/token guess, so the CLI check passes. */
const FREEBUFF_MESSAGE_TOKEN_WEIGHT_DIVISOR = 3;
/** The CLI charges each attached image 1,600 tokens in the same check. */
const FREEBUFF_IMAGE_MESSAGE_TOKENS = 1_600;
/** Reserve for the fixed transport wrapper (MCP harness note, bridge note and
 * the CLI's per-message overhead) appended after fitFreebuffPrompt. */
const FREEBUFF_TRANSPORT_RESERVE_TOKENS = 1_024;
/** The CLI's own estimator adds fixed tokens per message on top of text. */
const FREEBUFF_MESSAGE_OVERHEAD_TOKENS = 8;
/** Safety margin under the CLI limit for estimator rounding differences. */
const FREEBUFF_MESSAGE_SAFETY_MARGIN_TOKENS = 256;
/** Smallest prompt budget kept even for a tiny model window. */
const FREEBUFF_MIN_INPUT_BUDGET_TOKENS = 2_000;
/** Workspace file that carries text trimmed to fit the CLI new-message limit. */
const FREEBUFF_OVERFLOW_FILENAME = 'earlier-conversation.md';
/** Smallest useful earlier-history chunk worth a separate background message.
 *  An extra CLI message re-sends the CLI's own system prompt and tools, so a
 *  tiny chunk costs more than the context it preserves. */
const FREEBUFF_MIN_CONTEXT_MESSAGE_TOKENS = 8_000;
/** Standing-overhead reserve, mirroring the Antigravity contract: the CLI's
 *  own system prompt and tool surface occupy part of the window before
 *  Koryphaios's prompt is added. */
const FREEBUFF_STANDING_OVERHEAD_RATIO = 0.25;
const FREEBUFF_STANDING_OVERHEAD_FLOOR_TOKENS = 8_000;
const FREEBUFF_STANDING_OVERHEAD_CEILING_TOKENS = 48_000;
const FREEBUFF_OUTPUT_RESERVE_TOKENS = 8_192;
/** Conservative fallback window when a model (e.g. freebuff/cli-default) does
 *  not report its own context window, preventing unbounded paste payloads. */
const FREEBUFF_DEFAULT_FALLBACK_WINDOW_TOKENS = 128_000;
const FREEBUFF_TOOL_INPUT_SUMMARY_CHARS = 600;
const FREEBUFF_MIN_TRUNCATED_BLOCK_CHARS = 512;
const FREEBUFF_MIN_TRUNCATED_BLOCK_TOKENS = 200;
const FREEBUFF_BUDGET_LABEL = '[Koryphaios]';

export const FREEBUFF_PTY_UNAVAILABLE_ERROR =
  'Freebuff requires its logged-in CLI and a verified Linux bubblewrap runtime (native Linux or the pinned Docker runtime). Run "freebuff login", configure the runtime, and reconnect.';

const FREEBUFF_IMAGE_MIME_EXTENSIONS = new Map([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
  ['image/gif', 'gif'],
  ['image/bmp', 'bmp'],
  ['image/tiff', 'tiff'],
]);
const FREEBUFF_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const FREEBUFF_MAX_TOTAL_IMAGE_BYTES = 5 * 1024 * 1024;

export interface FreebuffPtyImage {
  data: string;
  mimeType: string;
  extension: string;
}

export interface FreebuffPtyTurn {
  prompt: string;
  images: FreebuffPtyImage[];
  /** Full text trimmed out of the pasted message; staged in the disposable
   *  workspace so the agent can still read it on demand. */
  overflow?: string;
  /** Older complete history blocks that fit the model's operative window but
   *  not its 128k single-message limit. Sent as separate background messages,
   *  oldest first, before the main prompt in the same CLI conversation. */
  contextMessages?: string[];
}

export interface FreebuffLogUsage {
  /** Context occupying the selected model's final request in this turn. */
  finalContextTokens: number;
  /** Sum of input context processed across selected-model requests in this turn. */
  inputTokensProcessed: number;
  requestCount: number;
  /** Individual request contexts, needed for size-tiered public pricing. */
  requestInputTokens: number[];
}

/**
 * Read the token evidence Freebuff itself writes before each agent request.
 * Its current log does not expose upstream output-token usage, so callers must
 * keep that side explicitly unknown instead of estimating it from text length.
 */
export function freebuffUsageFromLogRow(
  row: Record<string, unknown>,
  selectedModel: string,
): number | null {
  if (typeof row.msg !== 'string' || !row.msg.startsWith('Start agent ')) return null;
  const data =
    row.data && typeof row.data === 'object' ? (row.data as Record<string, unknown>) : {};
  if (data.model !== selectedModel) return null;
  const contextTokenCount = Number(data.contextTokenCount);
  if (!Number.isSafeInteger(contextTokenCount) || contextTokenCount < 1) return null;
  return contextTokenCount;
}

function nativeFreebuffBinary(profileDir?: string): string | null {
  const profileCandidates = [profileDir, freebuffConfigDir()]
    .filter((value): value is string => !!value)
    .flatMap((directory) =>
      executableSuffixes().map((suffix) => join(directory, `freebuff${suffix}`)),
    );
  const candidates = [...profileCandidates, findOnPath('freebuff') ?? ''].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

function parseModelSelection(model: string): { profileDir?: string; modelId: string } {
  if (!model.startsWith(ACCOUNT_PREFIX)) return { modelId: model };
  const rest = model.slice(ACCOUNT_PREFIX.length);
  const separator = rest.indexOf(':');
  if (separator < 1) return { modelId: model };
  try {
    return {
      profileDir: Buffer.from(rest.slice(0, separator), 'base64url').toString('utf8'),
      modelId: rest.slice(separator + 1),
    };
  } catch {
    return { modelId: model };
  }
}

/** Rendered token cost of one history block plus the separator that joins it. */
function freebuffBlockTokenCost(block: string): number {
  return freebuffMessageTokenEstimate(block) + 2;
}

/** Match the installed Freebuff CLI's own message estimator (its v_/KB
 *  functions): one token per 3 ASCII UTF-16 units, with three units of extra
 *  weight for every non-ASCII UTF-8 byte. Exported so tests can assert the
 *  same limit check the CLI applies. */
export function freebuffMessageTokenEstimate(text: string): number {
  if (!text) return 0;
  const utf8Bytes = Buffer.byteLength(text, 'utf8');
  return Math.ceil(
    (text.length + (utf8Bytes - text.length) * FREEBUFF_MESSAGE_TOKEN_WEIGHT_DIVISOR) /
      FREEBUFF_MESSAGE_TOKEN_WEIGHT_DIVISOR,
  );
}

function truncateFreebuffBlock(block: string, maxChars: number): string {
  if (block.length <= maxChars) return block;
  const marker = '\n\n[… truncated by Koryphaios to fit the Freebuff context window …]\n\n';
  const room = maxChars - marker.length;
  if (room <= 0) return '';
  const head = Math.floor(room * 0.6);
  const tail = room - head;
  return `${block.slice(0, head)}${marker}${block.slice(block.length - tail)}`;
}

function truncateFreebuffBlockToTokens(block: string, maxTokens: number): string {
  if (freebuffMessageTokenEstimate(block) <= maxTokens) return block;
  const marker = '\n\n[… truncated by Koryphaios to fit the Freebuff context window …]\n\n';
  if (freebuffMessageTokenEstimate(marker) > maxTokens) return '';
  const build = (kept: number) => {
    const head = Math.floor(kept * 0.6);
    const tail = kept - head;
    return `${block.slice(0, head)}${marker}${block.slice(block.length - tail)}`;
  };
  let low = 0;
  let high = block.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (freebuffMessageTokenEstimate(build(mid)) <= maxTokens) low = mid;
    else high = mid - 1;
  }
  return build(low);
}

/** True CLI guard for a new message: min(128,000, model operative window).
 *  The CLI's own estimator charges each attached image 1,600 tokens and adds
 *  fixed per-message overhead on top of the text. */
export function freebuffNewMessageLimitTokens(contextWindow?: number): number {
  return Math.min(
    FREEBUFF_MAX_NEW_MESSAGE_TOKENS,
    contextWindow && Number.isFinite(contextWindow) && contextWindow > 0
      ? contextWindow
      : FREEBUFF_DEFAULT_FALLBACK_WINDOW_TOKENS,
  );
}

/** Tokens the CLI sees in one new message: text + image charges + overhead. */
export function freebuffNewMessageTokenCost(text: string, imageCount = 0): number {
  return (
    freebuffMessageTokenEstimate(text) +
    Math.max(0, imageCount) * FREEBUFF_IMAGE_MESSAGE_TOKENS +
    FREEBUFF_MESSAGE_OVERHEAD_TOKENS
  );
}

function freebuffStandingOverheadTokens(modelWindow: number): number {
  return Math.min(
    FREEBUFF_STANDING_OVERHEAD_CEILING_TOKENS,
    Math.max(
      FREEBUFF_STANDING_OVERHEAD_FLOOR_TOKENS,
      Math.floor(modelWindow * FREEBUFF_STANDING_OVERHEAD_RATIO),
    ),
  );
}

/** Tokens one Freebuff turn may place in its conversation before the CLI's own
 *  context compaction starts: the operative window minus the CLI's standing
 *  prompt/tool overhead and output reserve. */
export function freebuffConversationBudgetTokens(contextWindow?: number): number {
  const modelWindow =
    contextWindow && Number.isFinite(contextWindow) && contextWindow > 0
      ? contextWindow
      : FREEBUFF_DEFAULT_FALLBACK_WINDOW_TOKENS;
  return Math.max(
    FREEBUFF_MIN_INPUT_BUDGET_TOKENS,
    modelWindow - freebuffStandingOverheadTokens(modelWindow) - FREEBUFF_OUTPUT_RESERVE_TOKENS,
  );
}

/** Normalize bridge instructions and drop the system prompt copy: the system
 *  prompt is budgeted into the turn prompt, so pasting it again doubles the
 *  message and can trip the CLI's new-message limit. Comparing normalized text
 *  avoids a second copy when line endings or paste delimiters differ. */
export function freebuffTransportInstructions(
  systemPrompt: string,
  instructions: readonly string[],
): string[] {
  const normalizedSystemPrompt = sanitizeFreebuffPasteText(systemPrompt).trim();
  return instructions
    .map((instruction) => sanitizeFreebuffPasteText(instruction).trim())
    .filter((instruction) => instruction.length > 0 && instruction !== normalizedSystemPrompt);
}

/** Budget reserved for the transport wrapper prepended to the turn prompt. */
export function freebuffTransportReserveTokens(wrapper: string): number {
  // Wrapper tokens + join separator + per-message overhead + ceil rounding.
  return freebuffMessageTokenEstimate(wrapper) + FREEBUFF_MESSAGE_OVERHEAD_TOKENS + 16;
}

interface FreebuffFittedPrompt {
  prompt: string;
  /** Full text trimmed out of the pasted message, saved in the workspace. */
  overflow?: string;
  /** Earlier history moved into separate background messages. */
  contextMessages?: string[];
}

function freebuffContextHeader(part: number, total: number): string {
  return (
    `${FREEBUFF_BUDGET_LABEL} Earlier Koryphaios conversation history, part ${part} of ${total}. ` +
    'This is background information only: do not use tools, run commands, or start the task. ' +
    'Reply with OK only. The actual request follows in a later message.'
  );
}

/** Pack older history blocks the 128k single-message limit cannot hold into
 *  separate background messages. Each stays under the CLI's per-message limit
 *  and the whole set plus the main prompt stays inside the model's operative
 *  window, so the CLI does not compact them away. Blocks are kept newest-first
 *  under budget; anything older stays only in earlier-conversation.md. */
function planFreebuffContextMessages(
  blocks: readonly string[],
  modelWindow: number,
  finalCostTokens: number,
): string[] {
  if (blocks.length === 0) return [];
  const perMessageTextBudget =
    freebuffNewMessageLimitTokens(modelWindow) -
    FREEBUFF_MESSAGE_SAFETY_MARGIN_TOKENS -
    FREEBUFF_MESSAGE_OVERHEAD_TOKENS;
  const headerReserve = freebuffMessageTokenEstimate(freebuffContextHeader(999, 999));
  const totalBudget =
    freebuffConversationBudgetTokens(modelWindow) -
    FREEBUFF_MESSAGE_SAFETY_MARGIN_TOKENS -
    Math.max(0, finalCostTokens);
  if (
    perMessageTextBudget <= headerReserve + FREEBUFF_MIN_TRUNCATED_BLOCK_TOKENS ||
    totalBudget <= headerReserve + FREEBUFF_MESSAGE_OVERHEAD_TOKENS + 64
  )
    return [];
  const chunkBudget = perMessageTextBudget - headerReserve;
  const listTokens = (chunk: readonly string[]) => freebuffMessageTokenEstimate(chunk.join('\n\n'));
  const chunkCost = (chunk: readonly string[]) =>
    listTokens(chunk) + headerReserve + 2 + FREEBUFF_MESSAGE_OVERHEAD_TOKENS;
  const chunksNewestFirst: string[][] = [];
  let current: string[] = [];
  let usedTokens = 0;
  // Newest elided blocks first: if the window cannot hold all of them, the
  // ones nearest the main prompt are the ones worth carrying in context.
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]!;
    let candidate = block;
    if (listTokens([candidate]) > chunkBudget) {
      // One oversized history block is clipped rather than dropped.
      const shortened = truncateFreebuffBlockToTokens(candidate, chunkBudget - 2);
      if (!shortened) continue;
      candidate = shortened;
    }
    if (current.length > 0 && listTokens([...current, candidate]) > chunkBudget) {
      const cost = chunkCost(current);
      if (usedTokens + cost > totalBudget) break;
      chunksNewestFirst.push(current);
      usedTokens += cost;
      current = [];
    }
    const projected =
      listTokens([...current, candidate]) + headerReserve + 2 + FREEBUFF_MESSAGE_OVERHEAD_TOKENS;
    if (usedTokens + projected > totalBudget) break;
    current.push(candidate);
    if (listTokens([candidate]) > chunkBudget - 2) {
      // A clipped block fills its own message; older blocks start a new one.
      chunksNewestFirst.push(current);
      usedTokens += chunkCost(current);
      current = [];
    }
  }
  if (current.length > 0) {
    const cost = chunkCost(current);
    if (usedTokens + cost <= totalBudget) {
      chunksNewestFirst.push(current);
      usedTokens += cost;
    }
  }
  if (chunksNewestFirst.length === 0) return [];
  const ordered = [...chunksNewestFirst].reverse();
  const contentTokens = ordered.reduce((sum, chunk) => sum + listTokens(chunk), 0);
  if (contentTokens < FREEBUFF_MIN_CONTEXT_MESSAGE_TOKENS) return [];
  const total = ordered.length;
  return ordered.map((chunk, index) =>
    // `chunk` was collected newest-first while budgeting; restore chronology.
    [freebuffContextHeader(index + 1, total), ...[...chunk].reverse()].join('\n\n'),
  );
}

function fitFreebuffPromptParts(
  systemPrompt: string,
  blocks: readonly string[],
  contextWindow?: number,
  reservedTokens = 0,
): FreebuffFittedPrompt {
  const trimmedSystem = systemPrompt.trim();
  const modelWindow =
    contextWindow && Number.isFinite(contextWindow) && contextWindow > 0
      ? contextWindow
      : FREEBUFF_DEFAULT_FALLBACK_WINDOW_TOKENS;
  // The CLI refuses a new message over min(128k, model window). The model
  // window must also hold the CLI's own system prompt and the reply, so a
  // small model caps the message below 128k. A large window (e.g. 375k) keeps
  // the full 128k new-message budget instead of taxing 25% of it.
  const messageCapTokens = Math.min(
    FREEBUFF_MAX_NEW_MESSAGE_TOKENS,
    freebuffConversationBudgetTokens(modelWindow),
  );
  const inputBudgetTokens = Math.max(
    FREEBUFF_MIN_INPUT_BUDGET_TOKENS,
    messageCapTokens -
      FREEBUFF_MESSAGE_SAFETY_MARGIN_TOKENS -
      Math.max(0, Math.floor(reservedTokens)),
  );
  const overflowPointer =
    `${FREEBUFF_BUDGET_LABEL} The full text that did not fit is in ${FREEBUFF_OVERFLOW_FILENAME} ` +
    'in this disposable workspace; read it with your file tool if you need it.';
  const systemTokens = freebuffMessageTokenEstimate(trimmedSystem);
  if (systemTokens >= inputBudgetTokens) {
    providerLog.warn(
      { provider: 'freebuff', headerTokens: systemTokens, inputBudgetTokens, contextWindow },
      'Freebuff system prompt alone exceeds the message budget; trimming it to fit',
    );
    const pointerTokens = freebuffMessageTokenEstimate(overflowPointer) + 4;
    const trimmed = truncateFreebuffBlockToTokens(
      trimmedSystem,
      Math.max(0, inputBudgetTokens - pointerTokens),
    );
    return {
      prompt: [trimmed, overflowPointer].filter(Boolean).join('\n\n'),
      overflow: [trimmedSystem, ...blocks].filter(Boolean).join('\n\n'),
    };
  }
  const elisionMarker = (count: number) =>
    `${FREEBUFF_BUDGET_LABEL} ${count} earlier message${count === 1 ? '' : 's'} omitted to fit ` +
    `this message. Any background messages sent before this one are part of that history; the full omitted context is in ${FREEBUFF_OVERFLOW_FILENAME} ` +
    'in this disposable workspace; read it with your file tool if you need it.';
  const markerReserve = freebuffMessageTokenEstimate(elisionMarker(blocks.length));
  let remaining = inputBudgetTokens - systemTokens - markerReserve;
  const kept: string[] = [];
  let overflowFrom = 0;
  let firstKeptIndex = blocks.length;
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]!;
    const cost = freebuffBlockTokenCost(block);
    if (cost <= remaining) {
      kept.unshift(block);
      remaining -= cost;
      firstKeptIndex = index;
      continue;
    }
    if (kept.length === 0 && remaining > FREEBUFF_MIN_TRUNCATED_BLOCK_TOKENS) {
      const shortened = truncateFreebuffBlockToTokens(block, remaining);
      if (shortened) {
        kept.unshift(shortened);
        firstKeptIndex = index;
      }
    }
    overflowFrom = index + 1;
    break;
  }
  const elided = blocks.length - kept.length;
  const overflow =
    overflowFrom > 0 ? blocks.slice(0, overflowFrom).filter(Boolean).join('\n\n') : undefined;
  if (elided === 0) {
    return {
      prompt: [trimmedSystem, ...kept].filter(Boolean).join('\n\n'),
      ...(overflow ? { overflow } : {}),
    };
  }
  const marker = elisionMarker(elided);
  const prompt = [trimmedSystem, marker, ...kept].filter(Boolean).join('\n\n');
  providerLog.warn(
    { provider: 'freebuff', elided, kept: kept.length, contextWindow, modelWindow },
    'Freebuff prompt exceeded the message budget; oldest turns elided',
  );
  // Complete older blocks excluded from this message can arrive as background
  // messages within the same CLI conversation when the operative window has
  // room. A block clipped into the main prompt is not repeated as context.
  const contextEnd = kept.length === 0 ? overflowFrom : firstKeptIndex;
  const contextMessages = planFreebuffContextMessages(
    blocks.slice(0, contextEnd),
    modelWindow,
    freebuffMessageTokenEstimate(prompt) + Math.max(0, Math.floor(reservedTokens)),
  );
  return {
    prompt,
    ...(overflow ? { overflow } : {}),
    ...(contextMessages.length ? { contextMessages } : {}),
  };
}

/** Safety net under the manager's verified-window projection: keep the newest
 *  turns that fit both the model window and the Freebuff CLI's own 128k-token
 *  new-message limit, mark how many older ones were elided, and truncate the
 *  newest oversized block or system prompt rather than returning a payload the
 *  CLI always refuses. reservedTokens accounts for attached images (1,600
 *  tokens each in the CLI check), per-message overhead and the transport
 *  wrapper appended after this prompt. */
export function fitFreebuffPrompt(
  systemPrompt: string,
  blocks: readonly string[],
  contextWindow?: number,
  reservedTokens = 0,
): string {
  return fitFreebuffPromptParts(systemPrompt, blocks, contextWindow, reservedTokens).prompt;
}

/** Normalize line endings and strip bracketed-paste delimiters so raw output
 *  from other providers' tools can never prematurely close the tmux paste frame
 *  or drift the TUI's character-count receipt. */
export function sanitizeFreebuffPasteText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/\x1b\[20[01]~/g, '');
}

function summarizeFreebuffToolInput(input: unknown): string {
  if (input === undefined || input === null) return '';
  try {
    const serialized = typeof input === 'string' ? input : JSON.stringify(input);
    if (!serialized || serialized === '{}') return '';
    return serialized.length > FREEBUFF_TOOL_INPUT_SUMMARY_CHARS
      ? `${serialized.slice(0, FREEBUFF_TOOL_INPUT_SUMMARY_CHARS)}…`
      : serialized;
  } catch {
    return '';
  }
}

/**
 * Keep text, tool activity, and image extraction in one pass over atomic
 * message blocks so multi-paragraph messages and cross-provider tool history
 * are never sliced mid-message when trimming to fit the context window.
 *
 * Only images on the active (latest) user message are materialized as live PTY
 * attachments; images from earlier turns become lightweight text placeholders
 * so prior vision turns from other providers never break a text-only Freebuff
 * turn or blow the 5 MB transport cap.
 */
export function buildFreebuffPtyTurn(
  systemPrompt: string,
  messages: ProviderMessage[],
  contextWindow?: number,
  wrapperReserveTokens = FREEBUFF_TRANSPORT_RESERVE_TOKENS,
): FreebuffPtyTurn {
  const images: FreebuffPtyImage[] = [];
  const lastUserIndex = (() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      if (messages[index]?.role === 'user') return index;
    }
    return -1;
  })();

  const blocks: string[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    const isLatestUserMessage = index === lastUserIndex;
    const content =
      typeof message.content === 'string'
        ? message.content
        : message.content
            .map((block) => {
              if (block.type === 'tool_use') {
                const args = summarizeFreebuffToolInput(block.toolInput);
                const name = block.toolName ?? 'unknown';
                return args ? `[Tool call: ${name}] ${args}` : `[Tool call: ${name}]`;
              }
              if (block.type === 'tool_result') {
                const name = block.toolName ? ` (${block.toolName})` : '';
                const status = block.isError ? ' ERROR' : '';
                const body = block.toolOutput ?? block.text ?? '';
                return `[Tool result${name}${status}]${body ? ` ${body}` : ''}`;
              }
              if (block.type !== 'image') return block.text ?? block.toolOutput ?? '';
              if (!isLatestUserMessage) return '[Earlier attached image omitted]';
              const mimeType = block.imageMimeType?.toLowerCase() ?? '';
              const extension = FREEBUFF_IMAGE_MIME_EXTENSIONS.get(mimeType);
              if (!extension) {
                throw new Error(
                  `Freebuff PTY does not support image type ${block.imageMimeType ?? '(missing)'}`,
                );
              }
              if (!block.imageData?.trim()) {
                throw new Error('Freebuff PTY received an image block without image data');
              }
              images.push({ data: block.imageData, mimeType, extension });
              return `[Attached image ${images.length}]`;
            })
            .filter(Boolean)
            .join('\n');
    const cleaned = sanitizeFreebuffPasteText(content).trim();
    if (cleaned) blocks.push(`${message.role.toUpperCase()}: ${cleaned}`);
  }

  const fitted = fitFreebuffPromptParts(
    sanitizeFreebuffPasteText(systemPrompt).trim(),
    blocks,
    contextWindow,
    Math.max(0, wrapperReserveTokens) +
      images.length * FREEBUFF_IMAGE_MESSAGE_TOKENS +
      FREEBUFF_MESSAGE_OVERHEAD_TOKENS,
  );
  return {
    prompt: fitted.prompt,
    images,
    ...(fitted.overflow ? { overflow: fitted.overflow } : {}),
    ...(fitted.contextMessages?.length ? { contextMessages: fitted.contextMessages } : {}),
  };
}

function decodeFreebuffImage(image: FreebuffPtyImage, index: number): Buffer {
  const encoded = image.data.replace(/\s/g, '');
  if (!encoded || encoded.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
    throw new Error(`Freebuff PTY image ${index + 1} is not valid base64`);
  }
  const decoded = Buffer.from(encoded, 'base64');
  const canonicalInput = encoded.replace(/=+$/, '');
  const canonicalDecoded = decoded.toString('base64').replace(/=+$/, '');
  if (canonicalDecoded !== canonicalInput) {
    throw new Error(`Freebuff PTY image ${index + 1} is not valid base64`);
  }
  if (decoded.byteLength > FREEBUFF_MAX_IMAGE_BYTES) {
    throw new Error(`Freebuff PTY image ${index + 1} exceeds the 10 MB image limit`);
  }
  return decoded;
}

function materializeFreebuffImages(images: FreebuffPtyImage[], workspace: string): string[] {
  let totalBytes = 0;
  return images.map((image, index) => {
    const decoded = decodeFreebuffImage(image, index);
    totalBytes += decoded.byteLength;
    if (totalBytes > FREEBUFF_MAX_TOTAL_IMAGE_BYTES) {
      throw new Error('Freebuff PTY images exceed the 5 MB combined image limit');
    }
    // Keep transport basenames short enough to match native attachment cards
    // without guessing at terminal clipping.
    const path = join(workspace, freebuffImageBasename(index, image.extension));
    writeManagedCliFile(path, decoded);
    return path;
  });
}

export function freebuffImageBasename(index: number, extension: string): string {
  return `ki${index + 1}.${extension}`;
}

// Read CLI-controlled paths INSIDE bwrap. Reading them on the host would let a
// native sandbox tool point a symlink at a host log/credential file. Output is
// bounded and offsets are bytes, not JS UTF-16 character positions.
export const FREEBUFF_LOG_READER = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const [root, rawOffsets] = process.argv.slice(1);
const offsets = new Map(JSON.parse(rawOffsets));
const chunks = [];
const MAX_ROW = 16 * 1024 * 1024;
let budget = 2 * 1024 * 1024;
let visited = 0;
// A step row repeats the whole prompt and can pass a megabyte. Drop what Kory
// never reads, then shorten long tool results, so one big row cannot end a turn.
function clip(value, limit) {
  if (typeof value === 'string')
    return value.length > limit ? value.slice(0, limit) + '\n[output clipped]' : value;
  if (Array.isArray(value)) return value.map((item) => clip(item, limit));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clip(v, limit)]));
}
function compact(line) {
  if (line.length <= 256 * 1024) return line;
  let row;
  try { row = JSON.parse(line.toString('utf8')); } catch { return null; }
  const data = row && row.data;
  if (data && typeof data === 'object') {
    for (const key of ['prompt', 'systemPrompt', 'messageHistory', 'newContent', 'cleanContent', 'patch'])
      delete data[key];
    if (data.toolResults) data.toolResults = clip(data.toolResults, 16 * 1024);
    if (data.toolResult) data.toolResult = clip(data.toolResult, 16 * 1024);
  }
  const small = Buffer.from(JSON.stringify(row) + '\n');
  return small.length <= 1024 * 1024 ? small : null;
}
function visit(dir, depth = 0) {
  if (depth > 12 || ++visited > 256) throw Error('log tree limit');
  if (!fs.existsSync(dir) || !fs.lstatSync(dir).isDirectory()) return;
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) visit(file, depth + 1);
    else if (entry.isFile() && entry.name === 'log.jsonl' && budget > 0) {
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const size = fs.fstatSync(fd).size;
        let offset = offsets.get(file) || 0;
        if (size < offset) offset = 0;
        const bytes = Buffer.alloc(Math.min(Math.max(0, size - offset), MAX_ROW));
        const read = bytes.subarray(0, fs.readSync(fd, bytes, 0, bytes.length, offset));
        const lines = [];
        let start = 0;
        for (let end; budget > 0 && (end = read.indexOf(10, start)) >= 0; start = end + 1) {
          const line = compact(read.subarray(start, end + 1));
          if (line) { lines.push(line); budget -= line.length; }
        }
        // A row beyond MAX_ROW is skipped; its tail then fails to parse and is ignored.
        if (!start && read.length === MAX_ROW) start = read.length;
        if (start)
          chunks.push({file, offset: offset + start, text: Buffer.concat(lines).toString('utf8')});
      } finally { fs.closeSync(fd); }
    }
  }
}
visit(root);
process.stdout.write(JSON.stringify(chunks));
`;

/** One retry for the intermittent in-container exec SIGKILL (exit 137). Only
 * idempotent, read-only execs may use it — never tool execution or isolation
 * assertions, where a retry could mask a real kill. */
async function retryOnceOnExec137<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if ((error as { code?: string | number }).code !== 137) throw error;
    return await run();
  }
}

export async function readFreebuffLogRows(
  runtime: Pick<FreebuffTurnRuntime, 'exec' | 'bunBinary'>,
  root: string,
  offsets: Map<string, number>,
): Promise<Record<string, unknown>[]> {
  const raw = await runtime.exec(
    runtime.bunBinary,
    ['-e', FREEBUFF_LOG_READER, root, JSON.stringify([...offsets])],
    { timeout: 10_000 },
  );
  const chunks: unknown = JSON.parse(raw);
  if (!Array.isArray(chunks))
    throw new FreebuffPtyError('Freebuff produced invalid log transport data');
  const rows: Record<string, unknown>[] = [];
  for (const chunk of chunks) {
    if (
      !chunk ||
      typeof chunk.file !== 'string' ||
      typeof chunk.text !== 'string' ||
      !Number.isSafeInteger(chunk.offset) ||
      chunk.offset < 0
    ) {
      throw new FreebuffPtyError('Freebuff produced invalid log transport data');
    }
    offsets.set(chunk.file, chunk.offset);
    for (const line of chunk.text.split('\n')) {
      try {
        const row: unknown = JSON.parse(line);
        if (row && typeof row === 'object' && !Array.isArray(row))
          rows.push(row as Record<string, unknown>);
      } catch {
        /* Ignore incomplete/unstructured diagnostic lines, never echo them. */
      }
    }
  }
  return rows;
}

type FreebuffTurnRuntime = Awaited<ReturnType<typeof createFreebuffTurnRuntime>>;
type FreebuffTmux = (args: string[]) => Promise<string>;

/** tmux -p is conditional on the pane's bracketed-paste flag. OpenTUI's
 * negotiated terminal state is not always visible to a detached tmux server.
 * Send one explicit paste frame so multiline input cannot become keystrokes.
 */
export async function pasteFreebuffBuffer(
  tmux: FreebuffTmux,
  session: string,
  buffer: string,
): Promise<void> {
  await tmux(['send-keys', '-l', '-t', session, '\x1b[200~']);
  await tmux(['paste-buffer', '-d', '-b', buffer, '-t', session]);
  await tmux(['send-keys', '-l', '-t', session, '\x1b[201~']);
}

/** Only adapter-owned messages may reach diagnostics; panes and child errors can contain secrets. */
class FreebuffPtyError extends Error {}

/** The bridge probe writes exactly one canonical JSON frame after fetching
 * its signed catalog. Exit zero alone is not readiness. Never expose stdout. */
function requireFreebuffCatalogReadyAck(output: string): void {
  const invalid = () => new FreebuffPtyError(
    'Freebuff could not confirm its Kory tools catalog readiness before starting. No private diagnostic output was retained.',
  );
  if (typeof output !== 'string' || !output.length || output.length > 128) throw invalid();
  const frame = output.endsWith('\n') ? output.slice(0,-1) : output;
  let value: unknown;
  try { value = JSON.parse(frame); } catch { throw invalid(); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  const { ready, toolCount } = value as { ready?: unknown; toolCount?: unknown };
  if (ready !== true || typeof toolCount !== 'number' ||
      !Number.isSafeInteger(toolCount) || toolCount < 0 ||
      frame !== JSON.stringify({ ready: true, toolCount })) throw invalid();
}


/** Codebuff retired the runtime this turn launched with (HTTP 410). Never
 * yielded to the caller directly; the stream wrapper self-heals once. */
class FreebuffUpdateRequiredError extends FreebuffPtyError {
  constructor(
    message: string,
    readonly version?: string,
  ) {
    super(message);
  }
}

/** The 0.2.36 TUI shows a native out-of-date screen instead of a composer. */
export function freebuffUpdateRequiredPane(pane: string): boolean {
  const screen = pane.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  return /This version of Freebuff is out of date/i.test(screen);
}

/** A Freebuff account admits ONE live model session; a second admission
 * supersedes the first, so another session already owns this account's slot —
 * a different chat on this backend, another Koryphaios backend, a zombie turn
 * container, the user's own CLI, or Freebuff Desktop. */
class FreebuffSessionSlotBusyError extends FreebuffPtyError {}

const FREEBUFF_SESSION_SLOT_BUSY =
  "This Freebuff account's live-session slot is in use by another session (Freebuff CLI, Freebuff Desktop, or another Koryphaios backend). Koryphaios never takes over another session. Close that session or take it over in the Freebuff TUI, then retry.";
const FREEBUFF_SESSION_SLOT_SUPERSEDED =
  "This Freebuff turn's session was taken over by another session (Freebuff CLI, Freebuff Desktop, or another Koryphaios backend). Koryphaios never takes over another session. Close the other session, then retry.";
const FREEBUFF_MANAGER_SLOT_DEADLOCK =
  "The Freebuff manager of this chat is holding the account's only live session, so a Freebuff worker/critic can't start a second one. Assign that role to another provider, or sign in a second Freebuff account with `freebuff login` in another profile.";

/** The 0.2.36 take-over prompts. Confirming one would kill the account's
 * other live session, so the pane is always a fail-fast slot-busy error —
 * Koryphaios never takes over another session. */
export function freebuffTakeoverPrompt(pane: string): boolean {
  const screen = pane.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  return (
    /Enter:\s*take over/i.test(screen) || /take over (?:that session|to stop|to move)/i.test(screen)
  );
}

/** The 0.2.36 waiting room: admitted but queued for model session capacity.
 * It is not a stuck turn — the bridge-startup deadline must ignore queued
 * time (the turn's own runtime limit still bounds everything). */
export function freebuffSessionQueued(pane: string): boolean {
  const screen = pane.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  return /in line, starting soon|starting your model session/i.test(screen);
}

/** Server-side session lifecycle codes carried on a log row's data.error —
 * as a bare string, an {error}/{code} field, or inside its JSON responseBody. */
export function freebuffSessionErrorCode(data: Record<string, unknown>): string | null {
  const error = data.error;
  if (typeof error === 'string' && error.trim()) return error.trim();
  if (freebuffRecord(error)) {
    for (const key of ['code', 'error']) {
      const code = error[key];
      if (typeof code === 'string' && code.trim()) return code.trim();
    }
  }
  return freebuffUpstreamError(data)?.code ?? null;
}

interface FreebuffUpstreamError {
  statusCode?: number;
  code?: string;
  message?: string;
  isRetryable?: boolean;
  confirmedRootFailure?: boolean;
}

/** Extract only the bounded upstream-error fields from a log row's data.error.
 * requestBodyValues, url, stack and headers are never read into diagnostics. */
function freebuffUpstreamError(data: Record<string, unknown>): FreebuffUpstreamError | null {
  const error = data.error;
  if (!freebuffRecord(error)) return null;
  const upstream: FreebuffUpstreamError = {};
  if (typeof error.statusCode === 'number' && Number.isFinite(error.statusCode))
    upstream.statusCode = error.statusCode;
  if (error.isRetryable === true) upstream.isRetryable = true;
  if (typeof error.responseBody === 'string' && error.responseBody.length <= 64 * 1024) {
    try {
      const parsed: unknown = JSON.parse(error.responseBody);
      if (freebuffRecord(parsed)) {
        const inner = freebuffRecord(parsed.error) ? parsed.error : parsed;
        if (typeof inner.code === 'string') upstream.code = inner.code;
        else if (typeof inner.error === 'string') upstream.code = inner.error;
        if (typeof inner.message === 'string') upstream.message = inner.message;
      }
    } catch {
      /* An unparseable body contributes nothing; it is never surfaced raw. */
    }
  }
  if (upstream.message === undefined && typeof error.message === 'string')
    upstream.message = error.message;
  return upstream;
}

function freebuffUpdateRequiredFromRow(data: Record<string, unknown>, msg = ''): boolean {
  const error = data.error;
  if (!freebuffRecord(error)) return false;
  if (
    typeof error.responseBody === 'string' &&
    error.responseBody.includes('freebuff_update_required')
  )
    return true;
  // The CLI also answers 410 for an ended session and a withdrawn model.
  const code = freebuffSessionErrorCode(data);
  if (code === 'session_expired' || code === 'model_unavailable') return false;
  // A bare 410 on an unrelated row must never trigger a runtime rebuild; only
  // the model-stream rows carry the retirement verdict.
  return (
    error.statusCode === 410 &&
    (msg === 'Error in AI SDK stream' || msg === 'Agent execution failed')
  );
}

/** Render the real upstream failure without prompt, request, url or token material. */
function freebuffUpstreamErrorMessage(upstream: FreebuffUpstreamError): string {
  const sanitized = (upstream.message ?? 'unknown upstream error')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/(eyJ|sk-|cb-)[A-Za-z0-9._-]{10,}/g, '[redacted]')
    .slice(0, 300)
    .trim();
  const detail = upstream.statusCode
    ? `HTTP ${upstream.statusCode}${upstream.code ? `, ${upstream.code}` : ''}`
    : (upstream.code ?? 'request failed');
  return `Freebuff model request failed (${detail}): ${sanitized || 'no upstream detail'}`;
}

function throwFreebuffUpstreamError(upstream: FreebuffUpstreamError): never {
  const message = freebuffUpstreamErrorMessage(upstream);
  if (FREEBUFF_CONNECTION_LOST.test(upstream.message ?? '')) {
    throw new FreebuffConnectionLostError(message);
  }
  throw Object.assign(new FreebuffPtyError(message), {
    transient:
      upstream.isRetryable === true ||
      upstream.statusCode === 429 ||
      (upstream.statusCode !== undefined && upstream.statusCode >= 500),
  });
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
}

export async function waitForFreebuffPoll(ms: number, signal?: AbortSignal): Promise<void> {
  checkAbort(signal);
  await new Promise<void>((resolveWait, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveWait();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export type FreebuffStartupState = 'ready' | 'welcome' | 'trust' | 'login' | 'waiting';
export function freebuffStartupState(pane: string): FreebuffStartupState {
  const screen = pane.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  if (/Load and run these\?\s*\[y\/N\]/i.test(screen)) return 'trust';
  if (
    /sign in to continue|log in to continue|please (?:log|sign) in|https?:\/\/\S+\/(?:login|auth)\b/i.test(
      screen,
    )
  )
    return 'login';
  // A banner or a long pane is NOT input readiness. This is 0.2.16's actual composer placeholder.
  if (/enter a coding task or \/ for commands/i.test(screen)) return 'ready';
  if (/start coding for free|press enter to continue/i.test(screen)) return 'welcome';
  return 'waiting';
}

export const FREEBUFF_NO_FREEBUCKS =
  'Freebuff has no Freebucks available for this account. Add Freebucks or choose a currently free model, then retry.';

/** A fresh account snapshot with a zero usable balance cannot admit a turn.
 *  Stale/unavailable snapshots are unknown, never zero, and a quota-exempt
 *  account is not limited by Freebucks. */
export function freebuffAccountBalanceError(
  snapshot: FreebuffAccountSnapshot | undefined,
): string | null {
  if (!snapshot || snapshot.status !== 'fresh' || !snapshot.hours) return null;
  if (snapshot.hours.quotaExempt === true) return null;
  if (!Number.isFinite(snapshot.hours.balance) || snapshot.hours.balance > 0) return null;
  return FREEBUFF_NO_FREEBUCKS;
}

/** Turn a native account-limit screen into an actionable provider error instead
 * of waiting for the MCP readiness deadline and reporting a misleading bridge
 * failure. The 0.2.36 concurrent-session gate offers "Enter: take over", which
 * would kill the account's other live session; never auto-confirm it. */
export function freebuffAccountLimitError(pane: string): string | null {
  const screen = pane.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  if (/concurrent-session limit/i.test(screen)) {
    return 'Freebuff reports that the account concurrent-session limit across CLI and Desktop is reached. Close another Freebuff session or take it over in the Freebuff TUI, then retry.';
  }
  return /(?:not enough|insufficient|no) freebucks?/i.test(screen) ? FREEBUFF_NO_FREEBUCKS : null;
}

/** Some paid/account models show a native confirmation after the prompt has
 * been accepted. It is a TUI action, not an MCP approval, so the PTY driver
 * must acknowledge this exact prompt before waiting for the bridge process. */
export function freebuffNeedsSessionConfirmation(pane: string): boolean {
  const screen = pane.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  return /enter\s*:\s*confirm\s+and\s+send/i.test(screen);
}

/** Trust is limited to the generated .agents directory, never a user checkout. */
export function freebuffPrivateCliArgs(runRoot: string, workspace: string): string[] {
  if (resolve(workspace) !== join(resolve(runRoot), 'workspace')) {
    throw new FreebuffPtyError('Freebuff refused to trust a non-private workspace');
  }
  return ['--cwd', workspace, '--trust-agents'];
}

/** Stage-progress hook for the pre-submission waits. The adapter forwards
 *  each tick as a `waiting` event so the user sees which stage the turn is
 *  in instead of silence until the outer manager idle abort. The direct/test
 *  callers pass nothing and get the old behaviour. */
export type FreebuffStageHook = (stage: string) => void;

export async function waitForFreebuffStartup(
  tmux: FreebuffTmux,
  session: string,
  signal?: AbortSignal,
  timeoutMs = 45_000,
  onStage?: FreebuffStageHook,
  queueTimeoutMs = FREEBUFF_QUEUE_WAIT_TIMEOUT_MS,
): Promise<void> {
  let startedAt = Date.now();
  let queuedSinceAt = 0;
  let lastWelcomeEnterAt = 0;
  // Active time, not wall time: a frozen host must not spend this deadline.
  while (activeElapsedMs(startedAt) < timeoutMs) {
    checkAbort(signal);
    const pane = await retryOnceOnExec137(() => tmux(['capture-pane', '-p', '-J', '-t', session]));
    checkAbort(signal);
    // Same fail-fast pane verdicts as the bridge-readiness loop below: a
    // retired runtime, a foreign live session, or an account limit must not
    // burn the whole startup deadline before being named.
    if (freebuffUpdateRequiredPane(pane))
      throw new FreebuffUpdateRequiredError('Freebuff reported its runtime as retired');
    if (freebuffTakeoverPrompt(pane))
      throw Object.assign(new FreebuffSessionSlotBusyError(FREEBUFF_SESSION_SLOT_BUSY), {
        transient: true,
      });
    const accountLimit = freebuffAccountLimitError(pane);
    if (accountLimit) throw new FreebuffPtyError(accountLimit);
    // The waiting room is server-side admission, not a stuck TUI: queued time
    // does not spend the startup deadline, mirroring the bridge loop. But the
    // queue itself is bounded total: an endlessly-queued session used to park
    // here forever (each poll resetting startedAt) with no event at all,
    // which is the silent five-then-thirty-minute hang users reported.
    const queued = freebuffSessionQueued(pane);
    if (queued) {
      startedAt = Date.now();
      if (!queuedSinceAt) queuedSinceAt = Date.now();
      if (activeElapsedMs(queuedSinceAt) > queueTimeoutMs)
        throw Object.assign(
          new FreebuffPtyError(
            'Freebuff stayed queued for model session capacity beyond the queue wait limit. Retry the turn, or pick another provider if it persists.',
          ),
          { transient: true },
        );
      onStage?.('queued');
    } else {
      queuedSinceAt = 0;
    }
    switch (freebuffStartupState(pane)) {
      case 'ready':
        return;
      case 'waiting':
        if (!queued) onStage?.('starting');
        break;
      // --trust-agents must have bypassed this for only our generated workspace.
      // Never blindly send Enter/y to arbitrary prompts (including tool approvals).
      case 'trust':
        throw new FreebuffPtyError('Freebuff did not accept the private workspace trust flag');
      case 'login':
        throw new FreebuffPtyError(
          'Freebuff CLI login is required; run "freebuff login" and reconnect',
        );
      case 'welcome':
        // A busy TUI can swallow this Enter (the same dropped-keystroke class
        // as the submission Enter the bridge loop resends). Resend while the
        // captured pane still shows the welcome gate, at most every 2 s.
        if (Date.now() - lastWelcomeEnterAt >= 2_000) {
          await tmux(['send-keys', '-t', session, 'Enter']);
          lastWelcomeEnterAt = Date.now();
        }
        break;
    }
    await waitForFreebuffPoll(250, signal);
  }
  // Before any submission, so a fresh attempt is safe and usually warm: the
  // registry's bounded same-model retry owns the recovery, like bridge
  // readiness. A permanent failure still surfaces after the retry budget.
  throw Object.assign(new FreebuffPtyError('Freebuff TUI did not reach its input-ready state'), {
    transient: true,
  });
}

/** OpenTUI processes bracketed paste asynchronously. Enter sent immediately
 * after tmux paste-buffer can submit the old empty composer and lose the turn.
 * Long pastes become native text attachments; short ones populate the composer.
 * Wait for the CLI's own receipt evidence before sending the submission key.
 */
/** Long pastes in the OpenTUI become native text attachments. Koryphaios
 *  measures prompts in UTF-16 code units (`string.length`), but the TUI counts
 *  characters of its own — including any line endings it normalizes — and the
 *  receipt may show thousands separators or a compact suffix ("12k chars")
 *  rather than the exact integer. Trust the fast path only when the displayed
 *  count is unambiguous: an exact integer match, or a compact form that
 *  resolves to this prompt's length within rounding. A displayed count that
 *  disagrees is never trusted — that is the stale-receipt case Enter must not
 *  submit blindly. */
export function freebuffPromptReceiptMatches(pane: string, promptLength: number): boolean {
  const stripped = pane.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  const compact = stripped.replace(/[,\s]/g, '');
  if (new RegExp(`(?:^|\\D)${promptLength}chars(?:$|\\D)`).test(compact)) return true;
  // OpenTUI may normalize CRLF or count Unicode code points instead of UTF-16
  // code units. Accept a displayed integer within a tight 1% (min 5 char) band
  // so multi-byte emoji never causes a false receipt timeout, while stale
  // receipts from a different prompt are still rejected.
  const tolerance = Math.max(5, Math.floor(promptLength * 0.01));
  const intMatch = /(?:^|\D)(\d{3,})chars(?:$|\D)/.exec(compact);
  if (intMatch) {
    const shownInt = Number.parseInt(intMatch[1]!, 10);
    if (Number.isFinite(shownInt) && Math.abs(shownInt - promptLength) <= tolerance) return true;
  }
  const compactMatch = /(?:^|\D)((?:\d+(?:\.\d+)?)k)chars(?:$|\D)/i.exec(compact);
  if (!compactMatch) return false;
  const shown = Number.parseFloat(compactMatch[1]!);
  if (!Number.isFinite(shown)) return false;
  // "12k" denotes a rounded value in [11.5k, 12.5k); allow a one-char
  // tolerance for the TUI's own rounding/normalization.
  const centre = shown * 1_000;
  return promptLength >= centre - 500 && promptLength <= centre + 500;
}

/** The last meaningful characters of the prompt, compacted so bordered
 *  wrapping cannot hide them. Used to confirm a short paste populated the
 *  composer verbatim, and as a secondary receipt for a long paste whose count
 *  the pane no longer shows distinctly. */
function freebuffPromptSuffix(pane: string, prompt: string): boolean {
  const screen = pane.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  const compactScreen = (value: string) => value.replace(/[\s\u2500-\u257f]/g, '');
  const suffix = compactScreen(prompt.trim().slice(-32));
  return suffix.length > 0 && compactScreen(screen).includes(suffix);
}

export function freebuffPromptReady(pane: string, prompt: string): boolean {
  if (prompt.length > 2_000) {
    // The toast can expire or sit above a clipped footer. The persistent
    // native text card also renders the exact count followed by "chars".
    // If the count is not distinctly visible (compact rounding, clipped
    // footer), fall back to the composer's own verbatim tail: the TUI
    // renders the attachment's trailing text, and a fresh paste is the only
    // way that exact suffix appears.
    return freebuffPromptReceiptMatches(pane, prompt.length) || freebuffPromptSuffix(pane, prompt);
  }
  // OpenTUI wraps inside a bordered composer rather than terminal autowrap,
  // so capture-pane -J retains the border between pieces of the same word.
  return freebuffPromptSuffix(pane, prompt);
}

export async function waitForFreebuffPromptReady(
  tmux: FreebuffTmux,
  session: string,
  prompt: string,
  signal?: AbortSignal,
  timeoutMs = 45_000,
  onStage?: FreebuffStageHook,
): Promise<void> {
  const startedAt = Date.now();
  // Active time, not wall time: a frozen host must not spend this deadline.
  while (activeElapsedMs(startedAt) < timeoutMs) {
    checkAbort(signal);
    const pane = await retryOnceOnExec137(() => tmux(['capture-pane', '-p', '-J', '-t', session]));
    onStage?.('prompt');
    if (freebuffPromptReady(pane, prompt)) return;
    if (['login', 'trust'].includes(freebuffStartupState(pane))) {
      throw new FreebuffPtyError('Freebuff could not accept the prompt in its logged-in composer');
    }
    await waitForFreebuffPoll(100, signal);
  }
  // Still before Enter: nothing was submitted, so a fresh attempt is safe.
  throw Object.assign(new FreebuffPtyError('Freebuff TUI did not acknowledge the pasted prompt'), {
    transient: true,
  });
}

/** One paste, one receipt wait, one re-paste if the first went unacknowledged.
 *  A bracketed-paste frame dropped by a busy TUI (a slow first paint after
 *  session admission, a rendering stall) leaves the composer empty or with a
 *  stale card; re-sending the identical buffer is idempotent before Enter has
 *  been pressed, and far cheaper than failing a whole handoff turn. Enter is
 *  never sent twice — if the re-paste still goes unacknowledged the turn fails
 *  here, before any submission, with the adapter's own message. */
export async function pasteAndConfirmFreebuffPrompt(
  tmux: FreebuffTmux,
  session: string,
  buffer: string,
  promptPath: string,
  transportPrompt: string,
  signal?: AbortSignal,
  receiptTimeoutMs?: number,
  onStage?: FreebuffStageHook,
): Promise<void> {
  const pasteOnce = async () => {
    await tmux(['load-buffer', '-b', buffer, promptPath]);
    await pasteFreebuffBuffer(tmux, session, buffer);
  };
  await pasteOnce();
  try {
    await waitForFreebuffPromptReady(
      tmux,
      session,
      transportPrompt,
      signal,
      receiptTimeoutMs,
      onStage,
    );
  } catch (error) {
    if (!(error instanceof FreebuffPtyError) || signal?.aborted) throw error;
    await pasteOnce();
    await waitForFreebuffPromptReady(
      tmux,
      session,
      transportPrompt,
      signal,
      receiptTimeoutMs,
      onStage,
    );
  }
}

async function waitForFreebuffImageReady(
  tmux: FreebuffTmux,
  session: string,
  filename: string,
  signal?: AbortSignal,
  onStage?: FreebuffStageHook,
): Promise<void> {
  const startedAt = Date.now();
  while (activeElapsedMs(startedAt) < 30_000) {
    checkAbort(signal);
    const pane = await retryOnceOnExec137(() => tmux(['capture-pane', '-p', '-J', '-t', session]));
    onStage?.('image');
    const filenameIndex = pane.indexOf(filename);
    if (filenameIndex >= 0) {
      const region = pane.slice(
        Math.max(0, filenameIndex - 500),
        filenameIndex + filename.length + 500,
      );
      if (region.includes('❌'))
        throw new FreebuffPtyError('Freebuff TUI rejected an attached image');
      if (!region.includes('processing…') && !region.includes('processing...')) return;
    }
    await waitForFreebuffPoll(250, signal);
  }
  // Still before submission, so a fresh attempt is safe.
  throw Object.assign(new FreebuffPtyError('Freebuff TUI did not finish attaching an image'), {
    transient: true,
  });
}

function freebuffRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function freebuffText(value: unknown): string | null {
  if (typeof value === 'string' && value.trim()) return value;
  if (Array.isArray(value)) {
    const text = value
      .map((item) => freebuffText(item))
      .filter((item): item is string => item !== null)
      .join('');
    return text.trim() ? text : null;
  }
  if (!freebuffRecord(value)) return null;
  for (const key of ['text', 'content', 'message', 'fullResponse']) {
    const text = freebuffText(value[key]);
    if (text) return text;
  }
  return null;
}

/** Extract the text-bearing shapes emitted by the native CLI log. */
export function freebuffResponseFromLogRow(row: Record<string, unknown>): string | null {
  const data = freebuffRecord(row.data) ? row.data : row;
  for (const key of ['fullResponse', 'lastMessage']) {
    const text = freebuffText(data[key]);
    if (text) return text;
  }
  const allMessages = data.allMessages;
  if (Array.isArray(allMessages)) {
    for (const message of [...allMessages].reverse()) {
      if (!freebuffRecord(message)) continue;
      const role = typeof message.role === 'string' ? message.role.toLowerCase() : '';
      if (role && !['assistant', 'model', 'agent'].includes(role)) continue;
      const text = freebuffText(message);
      if (text) return text;
    }
  }
  const structured = freebuffText(data.structuredOutput);
  return structured;
}

/** Nested agents commonly set shouldEndTurn. Only the main prompt owns turn completion. */
export function freebuffCompletionFromLogRow(
  row: Record<string, unknown>,
  hasResponseEvidence = false,
): 'pending' | 'success' | 'error' {
  if (row.msg !== 'Main prompt finished') return 'pending';
  const data =
    row.data && typeof row.data === 'object' ? (row.data as Record<string, unknown>) : {};
  const hasOutputType = typeof data.outputType === 'string' && data.outputType.trim().length > 0;
  const outputType = String(data.outputType ?? '')
    .replace(/[_-]/g, '')
    .toLowerCase();
  if (['lastmessage', 'allmessages', 'structuredoutput'].includes(outputType)) return 'success';
  if (hasOutputType) return 'error';
  // Some native builds omit outputType on a successful completion. Existing
  // main-agent response evidence is sufficient to distinguish that case from
  // a genuinely empty or failed turn without accepting an empty completion.
  return hasResponseEvidence ? 'success' : 'error';
}

function catalogRevision(
  accounts: FreebuffAccount[],
  findBinary = nativeFreebuffBinary,
): string | null {
  try {
    return accounts
      .map((account) => {
        const binary = findBinary(account.profileDir);
        if (!binary) throw new Error('missing binary');
        const metadata = statSync(binary);
        const credentials = statSync(join(account.profileDir, 'credentials.json'));
        return `${account.id}:${account.fingerprintId}:${binary}:${metadata.dev}:${metadata.ino}:${metadata.size}:${metadata.mtimeMs}:${credentials.ino}:${credentials.size}:${credentials.mtimeMs}`;
      })
      .join('|');
  } catch {
    return null;
  }
}

/** The subset of the revision that describes model *capabilities*: the
 * executable and profile identity. The CLI rewrites `credentials.json` whenever it rotates the
 * account token, and that rotation changes nothing about which picker models
 * exist. Treating it as a capability change blanked the menu and made every
 * status read during the reload report the saved `freebuff/catalog-*`
 * selection as "no longer available". */
function capabilityRevision(
  accounts: FreebuffAccount[],
  findBinary = nativeFreebuffBinary,
): string | null {
  try {
    return accounts
      .map((account) => {
        const binary = findBinary(account.profileDir);
        if (!binary) throw new Error('missing binary');
        const metadata = statSync(binary);
        return `${account.id}:${account.fingerprintId}:${binary}:${metadata.dev}:${metadata.ino}:${metadata.size}:${metadata.mtimeMs}`;
      })
      .join('|');
  } catch {
    return null;
  }
}

/** One account's contribution to the picker. `models` is always that account's
 * complete list: a failed account-catalog read reuses the last successful one
 * rather than collapsing to the bundled CLI-default sentinel. */
interface FreebuffAccountModels extends FreebuffCatalogRead {
  account: FreebuffAccount;
  handles?: Map<string, string>;
  nativeArtifact?: NativeFreebuffArtifact;
  nativeVersion?: string;
}

function priceSignature(prices: Record<string, number> | undefined): string {
  if (!prices) return '';
  return Object.entries(prices)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => `${key}:${value}`)
    .join('|');
}

function modelLimitFor(
  catalogModel: FreebuffBundledCatalog['models'][number],
  rateLimits: Record<string, FreebuffModelLimit> | undefined,
  limitByDigest: Map<string, FreebuffModelLimit> | undefined,
): FreebuffModelLimit | undefined {
  if (!rateLimits) return undefined;
  const handle = (catalogModel as { handle?: string }).handle;
  const candidates = [catalogModel.id, catalogModel.id.replace(/^freebuff\/catalog-/, ''), handle];
  for (const key of candidates) {
    if (typeof key === 'string' && key.length > 0 && rateLimits[key]) return rateLimits[key];
  }
  for (const digest of (catalogModel as { legacyDigests?: string[] }).legacyDigests ?? []) {
    const hit = limitByDigest?.get(digest);
    if (hit) return hit;
  }
  return undefined;
}

/** Provider field names and numbers, never a Kory-invented "limit" or unit. */
function formatModelLimit(limit: FreebuffModelLimit): string | undefined {
  const values = Object.entries(limit.values)
    // Scalar fields (the provider's own `limit`, window and count) read better
    // than a truncated nested breakdown, and the top-level names sort first.
    .sort(([a], [b]) => Number(a.includes('.')) - Number(b.includes('.')) || a.localeCompare(b))
    .slice(0, 3)
    .map(([field, value]) => `${field} ${value}`);
  if (values.length > 0) return values.join(' · ');
  if (limit.resetsAt) return `resets ${new Date(limit.resetsAt).toISOString().slice(0, 10)}`;
  return undefined;
}

/** Backend-only: the CLI's own operative window for an account model
 *  (`compactContext.maxContextLength`). ModelDef stays presentation-shaped. */
const freebuffCliWindowByModel = new WeakMap<ModelDef, number>();

export function freebuffCliWindowLimitForModel(model: ModelDef | undefined): number | undefined {
  return model ? freebuffCliWindowByModel.get(model) : undefined;
}

export function accountCatalogModels(
  account: FreebuffAccount,
  catalog: FreebuffBundledCatalog,
  multipleAccounts: boolean,
  prices?: Record<string, number>,
  rateLimits?: Record<string, FreebuffModelLimit>,
): ModelDef[] {
  const encodedProfile = Buffer.from(account.profileDir).toString('base64url');
  // The price table's legacy ids are the same strings the CLI hashes into each
  // catalog row's `legacyDigests` — digesting every price key once gives the
  // authoritative row→price join the picker itself uses.
  const priceByDigest = prices
    ? new Map(
        Object.entries(prices).map(([key, value]) => [
          freebuffLegacyModelDigest(key),
          { key, value },
        ]),
      )
    : undefined;
  // The live limit table is keyed by the same legacy upstream ids as the price
  // table, so the same digest join resolves a catalog row to its limit row.
  const limitByDigest = rateLimits
    ? new Map(
        Object.entries(rateLimits).map(([key, limit]) => [freebuffLegacyModelDigest(key), limit]),
      )
    : undefined;
  const limitKeyByDigest = rateLimits
    ? new Map(Object.keys(rateLimits).map((key) => [freebuffLegacyModelDigest(key), key]))
    : undefined;
  return catalog.models.map((catalogModel) => {
    const { id, name, multimodal, contextWindow, reasoningLevels } = catalogModel;
    const compactionMaxContextLength = (catalogModel as { compactionMaxContextLength?: number })
      .compactionMaxContextLength;
    const model = createGenericModel(
      multipleAccounts ? `${ACCOUNT_PREFIX}${encodedProfile}:${id}` : id,
      'freebuff',
    );
    model.name = multipleAccounts ? `${name} (${account.label})` : name;
    model.apiModelId = id;
    // The live price table is keyed by the account catalog's own identity —
    // catalog key, full routed id, or the opaque upstream handle. The handle
    // stays backend-only: it resolves a price row and is never serialized.
    const handle = (catalogModel as { handle?: string }).handle;
    const legacyDigests = (catalogModel as { legacyDigests?: string[] }).legacyDigests;
    let matchedLegacyId: string | undefined;
    let freebuckCost =
      prices?.[id] ??
      prices?.[id.replace(/^freebuff\/catalog-/, '')] ??
      (typeof handle === 'string' ? prices?.[handle] : undefined);
    if (priceByDigest) {
      for (const digest of legacyDigests ?? []) {
        const hit = priceByDigest.get(digest);
        if (hit !== undefined) {
          matchedLegacyId ??= hit.key;
          if (typeof freebuckCost !== 'number') freebuckCost = hit.value;
          break;
        }
      }
    }
    if (!matchedLegacyId && limitKeyByDigest) {
      for (const digest of legacyDigests ?? []) {
        const key = limitKeyByDigest.get(digest);
        if (key) {
          matchedLegacyId = key;
          break;
        }
      }
    }
    recordFreebuffCatalogMetadata(id, {
      displayName: name,
      ...(legacyDigests?.length ? { legacyDigests } : {}),
      ...(matchedLegacyId ? { legacyId: matchedLegacyId } : {}),
    });
    if (typeof freebuckCost !== 'number' && prices && typeof name === 'string' && name.length > 0) {
      freebuckCost = matchPriceByName(name, prices);
    }
    if (typeof freebuckCost === 'number') {
      model.freebuckCost = freebuckCost;
      // The provider's own absolute session price. A ratio against the cheapest
      // row is invariant when Freebuff reprices the whole table, which made a
      // real price change (and the allowance it buys) invisible in the picker.
      model.creditsLabel =
        freebuckCost === 0 ? 'Free' : `${Math.round(freebuckCost * 100) / 100} FB/h`;
    }
    const limit = modelLimitFor(catalogModel, rateLimits, limitByDigest);
    const limitLabel = limit ? formatModelLimit(limit) : undefined;
    if (limitLabel) model.providerLimitLabel = limitLabel;
    model.accountId = account.id;
    model.supportsAttachments = multimodal;
    model.vision = multimodal;
    if (reasoningLevels?.length) {
      model.canReason = true;
      model.reasoningLevels = [...reasoningLevels];
    }
    if (contextWindow && contextWindow >= 1_024) {
      model.contextWindow = contextWindow;
      model.contextVerified = true;
    }
    if (typeof compactionMaxContextLength === 'number' && compactionMaxContextLength > 0) {
      freebuffCliWindowByModel.set(
        model,
        contextWindow && contextWindow > 0
          ? Math.min(contextWindow, compactionMaxContextLength)
          : compactionMaxContextLength,
      );
    }
    return model;
  });
}

/** Tokens of a display name or price-key tail: alphabetic tokens in a set,
 * digit runs joined in order. 'v' before a digit is a version marker and is
 * dropped, so 'DeepSeek V4.1 Flash' and 'deepseek-v4-flash' compare alike. */
function priceMatchTokens(s: string): { alpha: Set<string>; digits: string } {
  const raw = s
    .toLowerCase()
    .replace(/v(?=\d)/g, '')
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .flatMap((token) => token.split(/(?<=[a-z])(?=\d)|(?<=\d)(?=[a-z])/))
    .filter(Boolean);
  return {
    alpha: new Set(raw.filter((token) => !/^\d+$/.test(token))),
    digits: raw.filter((token) => /^\d+$/.test(token)).join(''),
  };
}

/** Freebuff prices are keyed by legacy vendor/model ids while catalog rows use
 * m-* keys and opaque handles, so the only join is the display name. A key
 * tail's digit signature must equal the name's (a tail with no digits is
 * version-agnostic); the name's alphabetic tokens must all appear in the tail.
 * An exact alpha-set match wins over subset matches, and any ambiguity is a
 * miss — an absent badge is honest, a wrong rate is not. */
function matchPriceByName(displayName: string, prices: Record<string, number>): number | undefined {
  const name = priceMatchTokens(displayName);
  let exact: number | undefined;
  let exactCount = 0;
  let subset: number | undefined;
  let subsetCount = 0;
  for (const [key, price] of Object.entries(prices)) {
    const tail = priceMatchTokens(key.split('/').pop() ?? key);
    if (tail.digits.length > 0 && tail.digits !== name.digits) continue;
    if (![...name.alpha].every((token) => tail.alpha.has(token))) continue;
    if (tail.alpha.size === name.alpha.size) {
      exact = price;
      exactCount++;
    } else {
      subset = price;
      subsetCount++;
    }
  }
  if (exactCount === 1) return exact;
  if (exactCount === 0 && subsetCount === 1) return subset;
  return undefined;
}

/** The CLI's own notice that the hourly session ended under a running agent. */
export function freebuffSessionEndedPane(pane: string): boolean {
  const compact = pane.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\s\u2500-\u257f]/g, '');
  return /Yourfreesessionended(?:,sotheagentstoppedhere|beforethismessagewasprocessed)/.test(
    compact,
  );
}

export interface FreebuffContinuationStep {
  kind: 'text' | 'tool';
  text: string;
}

/** Build a bounded continuation summary from structured steps, preserving the
 *  newest complete steps rather than slicing raw delta text mid-word or mid-JSON. */
export function formatFreebuffContinuation(
  steps: readonly FreebuffContinuationStep[],
  maxChars = FREEBUFF_CONTINUATION_CHARS,
): string {
  const kept: string[] = [];
  let remaining = maxChars;
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const text = steps[index]!.text.trim();
    if (!text) continue;
    const cost = text.length + (kept.length > 0 ? 2 : 0);
    if (cost <= remaining) {
      kept.unshift(text);
      remaining -= cost;
      continue;
    }
    if (kept.length === 0 && remaining > FREEBUFF_MIN_TRUNCATED_BLOCK_CHARS) {
      const shortened = truncateFreebuffBlock(text, remaining);
      if (shortened) kept.unshift(shortened);
    }
    break;
  }
  const omitted = steps.length - kept.length;
  if (omitted > 0 && kept.length > 0) {
    return `[${omitted} earlier partial step${omitted === 1 ? '' : 's'} omitted]\n\n${kept.join('\n\n')}`;
  }
  return kept.join('\n\n');
}

/** The same turn in a fresh session: what already happened, then "carry on".
 * Kory tool effects are durable, so the new session must not redo them. */
function freebuffContinuationRequest(
  request: StreamRequest,
  progress: readonly FreebuffContinuationStep[],
): StreamRequest {
  if (progress.length === 0) return request;
  const summary = formatFreebuffContinuation(progress);
  if (!summary) return request;
  return {
    ...request,
    messages: [
      ...request.messages,
      { role: 'assistant', content: summary },
      {
        role: 'user',
        content:
          'The Freebuff turn was interrupted and Koryphaios started a new one. The work above already happened. Continue the same task from where it stopped, without repeating completed steps.',
      },
    ],
  };
}

/** Per-turn channel for an attempt to report a Codebuff runtime retirement to
 * the stream wrapper without yielding a caller-visible error. */
interface FreebuffAttemptState {
  accountId?: string;
  updateRequired?: { version?: string; kind?: 'native' | 'docker' };
  sessionExpired?: boolean;
  connectionLost?: string;
}

class FreebuffSessionExpiredError extends Error {}
class FreebuffConnectionLostError extends Error {}

/**
 * Best-effort graceful TUI exit before the forced teardown. Ctrl-C is the
 * TUI's stop/quit key; sending it twice (stop, then quit) gives Freebuff's
 * clean-exit path a chance to release its server-side session lease. This is
 * DEFENSIVE: a stale crashed-session lease was observed once to produce the
 * concurrent-session gate, but our own teardown leaving such a lease was
 * never reproduced on back-to-back turns. Kept because it is bounded and
 * cannot delay forced cleanup past the timeout; it never throws.
 */
async function gracefulFreebuffTuiExit(
  runtime: FreebuffTurnRuntime | undefined,
  timeoutMs = 5_000,
): Promise<void> {
  if (!runtime) return;
  try {
    await runtime.tmux(['send-keys', '-t', runtime.session, 'C-c']);
    await Bun.sleep(400);
    await runtime.tmux(['send-keys', '-t', runtime.session, 'C-c']);
  } catch {
    return;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await runtime.tmux(['has-session', '-t', runtime.session]);
    } catch {
      return;
    }
    await Bun.sleep(250);
  }
}

const freebuffDependencies = {
  discoverAccounts: discoverFreebuffAccounts,
  findBinary: nativeFreebuffBinary,
  captureNativeArtifact: captureNativeFreebuffArtifact,
  discoverCatalog: async (binary: string, exactNativeSHA256?:string): Promise<FreebuffBundledCatalog> => {
    if (getFreebuffRuntimeStatus().kind === 'docker') {
      const catalog = getFreebuffRuntimeCatalog();
      if (!catalog) throw new Error('Freebuff execution catalog is not qualified');
      return catalog;
    }
    return discoverFreebuffBundledCatalog(binary,exactNativeSHA256);
  },
  discoverAccountCatalog: getFreebuffModelCatalog,
  peekAccountSnapshot: peekFreebuffAccountSnapshot,
  refreshAccountSnapshot: getFreebuffAccountSnapshot,
  runtimeStatus: getFreebuffRuntimeStatus,
  refreshRuntimeStatus: refreshFreebuffRuntimeStatus,
  scheduleRuntimeUpdate: scheduleFreebuffRuntimeUpdate,
  forceRuntimeUpdate: forceFreebuffRuntimeUpdate,
  createRuntime: createFreebuffTurnRuntime,
  prepareBridge: prepareFreebuffBridge,
  createLease: createKoryBridgeGrantLease,
  materializeCredentials: materializeFreebuffCredentials,
  getBridge: getCliBridge,
  createRunRoot: () =>
    join(
      homedir(),
      '.koryphaios',
      'freebuff-runs',
      `${Date.now()}-${randomBytes(8).toString('hex')}`,
    ),
  readLogRows: readFreebuffLogRows,
  readChatBlocks: readFreebuffChatBlocks,
  // Grace before a displaced CLI session (the 'session over' startup row with
  // no following send-message) is declared fatal during bridge readiness.
  sessionLostGraceMs: 30_000,
  connectionRetryDelayMs: 3_000,
  // Turn idle and queue budgets (see the FREEBUFF_* constants above). Tests
  // shrink these to keep hang scenarios fast.
  turnIdleTimeoutMs: FREEBUFF_TURN_IDLE_TIMEOUT_MS,
  queueWaitTimeoutMs: FREEBUFF_QUEUE_WAIT_TIMEOUT_MS,
  waitingHeartbeatMs: FREEBUFF_WAITING_HEARTBEAT_MS,
  // Per-account live-session slot: capacity 1, serialized locally because a
  // second Freebuff admission supersedes the first instead of queueing.
  acquireSessionSlot: (
    accountId: string,
    request: FreebuffSessionSlotRequest,
  ): Promise<() => void> => acquireFreebuffSessionSlot(accountId, request),
  peekSessionSlot: (accountId: string): FreebuffSessionSlotHolderInfo | null =>
    peekFreebuffSessionSlot(accountId),
};

/** Injectable boundary for credential-free lifecycle tests; production uses only these safe defaults. */
export type FreebuffProviderDependencies = typeof freebuffDependencies;

export interface FreebuffActiveTurn {
  accountId: string;
  sessionId: string;
  role: string;
  startedAt: number;
  deadlineAt: number;
}

/** Active turns keyed by account id — the per-account live-session slot unit —
 * so the account route can surface a truthful per-turn session countdown. */
const activeFreebuffTurns = new Map<string, FreebuffActiveTurn>();

export function freebuffActiveTurnForAccount(accountId: string): FreebuffActiveTurn | null {
  const turn = activeFreebuffTurns.get(accountId) ?? null;
  if (turn && turn.deadlineAt <= Date.now()) {
    activeFreebuffTurns.delete(accountId);
    return null;
  }
  return turn;
}

/** Test seam: drop all tracked turns without touching the real slot map. */
export function clearFreebuffActiveTurnsForTests(): void {
  activeFreebuffTurns.clear();
}

/** Call and result evidence can arrive in separate log rows or polls. */
export function freebuffToolEvents(
  data: Record<string, unknown>,
  calls: Map<string, Record<string, unknown>>,
  results: Map<string, Record<string, unknown>>,
  emitted: Set<string>,
): ProviderEvent[] {
  for (const [key, destination] of [
    ['toolCalls', calls],
    ['toolResults', results],
  ] as const) {
    for (const value of Array.isArray(data[key]) ? data[key] : []) {
      if (!value || typeof value !== 'object') continue;
      const record = value as Record<string, unknown>;
      const id = typeof record.toolCallId === 'string' ? record.toolCallId : '';
      if (id && !emitted.has(id)) destination.set(id, record);
    }
  }
  const events: ProviderEvent[] = [];
  for (const [id, call] of calls) {
    const result = results.get(id);
    if (!result) continue;
    const tool = recordedToolIdentity(
      recordedToolName(call) ?? recordedToolName(result),
      recordedToolInput(call.input),
    );
    const outcome = codebuffToolResult(result.content);
    events.push({
      type: 'tool_executed',
      toolCallId: id,
      // Keep native sandbox provenance in the internal namespace. The UI
      // strips only this prefix when displaying the actual tool identifier.
      toolName: tool.name
        ? tool.name.startsWith('kory__')
          ? tool.name
          : `freebuff_sandbox__${tool.name}`
        : undefined,
      toolInput: JSON.stringify(tool.input),
      toolOutput: outcome.output,
      isError: outcome.isError || result.isError === true,
    });
    emitted.add(id);
    calls.delete(id);
    results.delete(id);
  }
  return events;
}

export class FreebuffProvider implements Provider {
  readonly imageInputTransport = 'native' as const;
  readonly name = 'freebuff' as const;
  private models: ModelDef[] = [];
  private modelDiscoveryError: string | undefined;
  private forcedRefreshRevision: string | null = null;
  private refreshInFlight: Promise<ModelDef[]> | null = null;
  private loadedCatalogRevision: string | null = null;
  /** A changed executable or account fingerprint invalidates the previous menu. */
  private loadedCapabilityRevision: string | null = null;
  private catalogRefreshAt = 0;
  private pickerRefreshPending = false;
  private readonly picker = new FreebuffPicker();
  /** Signatures of the price tables the loaded model labels were built from. */
  private accountPriceSignatures = new Map<string, string>();

  private readonly deps: FreebuffProviderDependencies;

  constructor(
    readonly config: ProviderConfig,
    dependencies: Partial<FreebuffProviderDependencies> = {},
  ) {
    this.deps = { ...freebuffDependencies, ...dependencies };
    if (!config.disabled) {
      laneRun('freebuff-initial-discovery', async () => {
        await this.deps.refreshRuntimeStatus();
        if (this.isAvailable()) await this.refreshModels();
      });
    }
  }

  isAvailable(): boolean {
    if (this.config.disabled || !this.deps.runtimeStatus().available) return false;
    return this.deps
      .discoverAccounts()
      .some(
        (account) =>
          existsSync(join(account.profileDir, 'credentials.json')) &&
          this.deps.findBinary(account.profileDir) !== null,
      );
  }

  /** A failed runtime probe is never sticky: refresh (coalesced and
   * rate-limited inside refreshFreebuffRuntimeStatus) before a cached failure
   * is allowed to refuse the turn at admission. */
  async refreshAvailability(): Promise<boolean> {
    await this.deps.refreshRuntimeStatus();
    return this.isAvailable();
  }

  getOfflineReason(): string | undefined {
    if (this.config.disabled || this.isAvailable()) return undefined;
    const accounts = this.deps.discoverAccounts();
    if (accounts.length === 0) {
      return 'Freebuff is signed out. Run "freebuff login" in your terminal to reconnect.';
    }
    const hasExecutableAndCreds = accounts.some(
      (account) =>
        existsSync(join(account.profileDir, 'credentials.json')) &&
        this.deps.findBinary(account.profileDir) !== null,
    );
    if (!hasExecutableAndCreds) {
      return 'Freebuff CLI binary or login file was not found. Reinstall Freebuff or run "freebuff login".';
    }
    const runtime = this.deps.runtimeStatus();
    if (!runtime.available) {
      const reason = runtime.reason ?? '';
      if (/has not been checked yet/i.test(reason)) {
        return 'Freebuff runtime is starting up…';
      }
      if (/docker|colima|daemon|cannot connect/i.test(reason)) {
        return 'Freebuff is offline — Docker isn’t running. Start Docker or Colima to use Freebuff.';
      }
      return reason || 'Freebuff isolated runtime is offline.';
    }
    return undefined;
  }

  /** listModels is synchronous. Publish the replacement when a read it
   * initiated finishes so the open picker needs no second manual refresh. */
  private refreshPicker(force: boolean): void {
    if (this.pickerRefreshPending) return;
    this.pickerRefreshPending = true;
    laneRun('freebuff-catalog-refresh', async () => {
      try {
        const before = this.models;
        const models = await this.refreshModels(force);
        if (
          before !== models &&
          this.models === models &&
          JSON.stringify(before) !== JSON.stringify(models)
        )
          getCatalogRefreshScheduler()?.publishObservedCatalog(this);
      } finally {
        this.pickerRefreshPending = false;
      }
    });
  }

  listModels(): ModelDef[] {
    const accounts = this.deps.discoverAccounts();
    const capability = capabilityRevision(accounts, this.deps.findBinary);
    const revision = catalogRevision(accounts, this.deps.findBinary);
    if (!this.isAvailable()) return this.models;
    if (capability !== this.loadedCapabilityRevision) {
      // A replaced CLI executable invalidates its old model capabilities
      // immediately. Do not display a stale menu while the new binary is read.
      this.models = [];
      this.loadedCapabilityRevision = null;
      this.refreshPicker(true);
      return this.models;
    }
    if (
      (revision !== this.loadedCatalogRevision || Date.now() >= this.catalogRefreshAt) &&
      !this.refreshInFlight
    ) {
      // The same profile needs another check after a token rotation, deadline or failure.
      // Reload in the background and keep serving the models this binary already
      // proved, so a status read mid-reload cannot report an empty catalog.
      this.refreshPicker(false);
    }
    return this.models;
  }

  /** Compare the provider's latest price tables with the labels currently
   *  loaded. Returns true when a caller should rebuild them. */
  noteAccountPrices(
    entries: Array<{ accountId: string; prices?: Record<string, number> }>,
  ): boolean {
    let changed = false;
    for (const entry of entries) {
      const signature = priceSignature(entry.prices);
      if (this.accountPriceSignatures.get(entry.accountId) !== signature) {
        this.accountPriceSignatures.set(entry.accountId, signature);
        changed = true;
      }
    }
    return changed;
  }

  private recordAccountPrices(accountId: string, prices: Record<string, number> | undefined): void {
    this.accountPriceSignatures.set(accountId, priceSignature(prices));
  }

  getModelDiscoveryError(): string | undefined {
    return this.modelDiscoveryError;
  }

  isModelDiscoveryInFlight(): boolean {
    return this.refreshInFlight !== null;
  }

  private projectPicker(
    accounts: FreebuffAccount[],
    observations: FreebuffAccountModels[],
    generation: number,
    fromTurn: boolean,
  ) {
    const byAccount = new Map(observations.map((item) => [item.account.id, item]));
    const profiles = accounts.map((account) => ({
      id: account.id,
      revision: catalogRevision([account], this.deps.findBinary),
    }));
    const { models, notices, refreshAt } = this.picker.project(profiles, byAccount, generation);
    this.catalogRefreshAt = refreshAt;
    this.loadedCatalogRevision = catalogRevision(accounts, this.deps.findBinary);
    this.loadedCapabilityRevision = capabilityRevision(accounts, this.deps.findBinary);
    this.modelDiscoveryError =
      models.length === 0
        ? `Freebuff model discovery failed: ${notices.join('; ').slice(0, 500) || 'the installed binary reported no picker models'}`
        : notices.length > 0
          ? `Some Freebuff accounts could not be discovered: ${notices.join('; ').slice(0, 500)}`
          : undefined;
    const changed = fromTurn && JSON.stringify(this.models) !== JSON.stringify(models);
    this.models = models;
    if (changed) {
      laneRun('freebuff-selector-update', async () => {
        getCatalogRefreshScheduler()?.publishObservedCatalog(this);
      });
    }
    return models;
  }

  /** A turn verifies only its candidate profiles. The catalog client coalesces
   * simultaneous live reads by profile and credential revision. Keep the result
   * private through slot admission so a picker refresh cannot change its handle. */
  private async readAccountModels(
    account: FreebuffAccount,
    multipleAccounts: boolean,
    purpose: 'turn' | 'refresh' | 'background',
  ): Promise<FreebuffAccountModels> {
    const forTurn = purpose === 'turn';
    const previous = this.picker.previous(
      account.id,
      catalogRevision([account], this.deps.findBinary),
      multipleAccounts,
    );
    const forceRefresh = purpose !== 'background';
    const binary = this.deps.findBinary(account.profileDir);
    if (!binary) throw new Error('Freebuff executable is missing for an account');
    let catalog: FreebuffBundledCatalog;
    let nativeArtifact:NativeFreebuffArtifact|undefined;
    const native = this.deps.runtimeStatus().kind==='native';
    try {
      if (forTurn&&native)nativeArtifact=this.deps.captureNativeArtifact(binary);
      catalog = await this.deps.discoverCatalog(binary,nativeArtifact?.binarySHA256);
      if(nativeArtifact&&!sameNativeFreebuffArtifact(nativeArtifact,this.deps.captureNativeArtifact(binary)))
        throw new Error('Freebuff native catalog executable changed while reading.');
    } catch {
      // A CLI self-update can replace the binary while it is being read.
      // That is a transient read failure, not proof its models vanished:
      // keep the last successful catalog instead of blanking the picker and
      // refusing the next turn's selection.
      if (previous)
        return {
          account,
          models: previous.models,
          prices: previous.prices,
          notice: `The installed Freebuff CLI could not be read for ${account.label}; using the last successful catalog`,
          degraded: true,
        };
      throw new Error('The installed Freebuff CLI catalog could not be read');
    }
    let qualifiedRuntime = this.deps.runtimeStatus();
    if (native && compareFreebuffVersions(catalog.cliVersion,FREEBUFF_MIN_RUNTIME_VERSION)<0)
      return {account,models:[],notice:'The selected Freebuff native executable version is retired. Update this account runtime before retrying.'};
    if (
      qualifiedRuntime.kind==='docker' &&
      qualifiedRuntime.available &&
      qualifiedRuntime.version &&
      catalog.cliVersion !== qualifiedRuntime.version
    ) {
      // A host CLI self-update can race the cached probe: force one
      // re-probe of the real runtime before refusing the account.
      qualifiedRuntime = await this.deps.refreshRuntimeStatus(true);
    }
    if (
      qualifiedRuntime.kind==='docker' &&
      qualifiedRuntime.available &&
      qualifiedRuntime.version &&
      catalog.cliVersion !== qualifiedRuntime.version
    )
      return {
        account,
        models: [],
        notice:
          'The installed CLI version differs from the qualified execution runtime; update and requalify the runtime before using this account',
      };
    // The bundled catalog has no live price table of its own, but the
    // account snapshot may already have one cached. Use it so the labels
    // follow the provider instead of a compiled table.
    const cachedHours = this.deps.peekAccountSnapshot(account.profileDir)?.hours;
    const cachedPrices = cachedHours?.prices;
    const bundled = accountCatalogModels(
      account,
      catalog,
      multipleAccounts,
      cachedPrices,
      cachedHours?.rateLimits,
    );
    if (!forTurn) this.recordAccountPrices(account.id, cachedPrices);
    const nativeEvidence=nativeArtifact?{nativeArtifact,nativeVersion:catalog.cliVersion}:{};
    if (catalog.selectionMode !== 'cli-managed')
      return { account, models: bundled, prices: cachedPrices, ...nativeEvidence };
    try {
      const live = await this.deps.discoverAccountCatalog(account.profileDir, forceRefresh);
      // Prices are presentation-only: a billing-endpoint hiccup must never
      // discard a catalog read that just succeeded.
      let prices = cachedPrices;
      if (!forTurn) {
        try {
          const accountSnapshot = await this.deps.refreshAccountSnapshot(
            account.profileDir,
            forceRefresh,
          );
          prices = accountSnapshot.hours?.prices;
        } catch {
          prices = previous?.prices;
        }
        this.recordAccountPrices(account.id, prices);
      }
      const models = accountCatalogModels(
        account,
        { ...catalog, models: [...catalog.models, ...live.models] },
        multipleAccounts,
        prices,
        this.deps.peekAccountSnapshot(account.profileDir)?.hours?.rateLimits,
      );
      const handles = new Map(live.models.map((model) => [model.id, model.handle]));
      return { account, models, handles, prices, refreshAt: live.refreshAt, ...nativeEvidence };
    } catch {
      // The account catalog is the only source of real picker models. A
      // failed read (network, Keychain consent, expired token) must not
      // collapse this account to the bundled CLI-default sentinel: that
      // made the user's saved `freebuff/catalog-*` selection permanently
      // "no longer available" over a transient failure. Serve the last
      // successful catalog and retry on a short cooldown instead.
      if (previous)
        return {
          account,
          models: previous.models,
          prices: previous.prices,
          notice: `Account models could not be refreshed for ${account.label}; using the last successful account catalog`,
          degraded: true,
        };
      return {
        account,
        models: bundled,
        notice: 'Account models could not be refreshed; check the CLI login and refresh models',
        degraded: true,
      };
    }
  }

  refreshModels(forceRefresh = false): Promise<ModelDef[]> {
    const accounts = this.deps.discoverAccounts();
    const revision = catalogRevision(accounts, this.deps.findBinary);
    if (this.refreshInFlight) {
      // A forced refresh must follow a cache-eligible read, but concurrent
      // explicit refreshes of the same profiles can share the entire operation.
      if (!forceRefresh || (revision && this.forcedRefreshRevision === revision))
        return this.refreshInFlight;
      return this.refreshInFlight.then(() => this.refreshModels(true));
    }
    this.deps.scheduleRuntimeUpdate();
    const capabilityAtStart = capabilityRevision(accounts, this.deps.findBinary);
    if (
      !forceRefresh &&
      revision &&
      revision === this.loadedCatalogRevision &&
      Date.now() < this.catalogRefreshAt
    )
      return Promise.resolve(this.models);
    if (accounts.length === 0) {
      this.picker.clear();
      this.models = [];
      this.loadedCatalogRevision = null;
      this.loadedCapabilityRevision = null;
      this.modelDiscoveryError =
        'Freebuff CLI is not signed in. Run "freebuff login" and reconnect.';
      return Promise.resolve([]);
    }
    if (!revision) {
      this.picker.clear();
      this.models = [];
      this.loadedCatalogRevision = null;
      this.loadedCapabilityRevision = null;
      this.modelDiscoveryError =
        'Freebuff executable was not found for the signed-in CLI account. Reinstall Freebuff and reconnect.';
      return Promise.resolve([]);
    }

    const generation = this.picker.begin();
    this.forcedRefreshRevision = forceRefresh ? revision : null;
    this.refreshInFlight = Promise.allSettled(
      accounts.map((account) =>
        this.readAccountModels(
          account,
          accounts.length > 1,
          forceRefresh ? 'refresh' : 'background',
        ),
      ),
    )
      .then((results) => {
        const current = this.deps.discoverAccounts();
        const currentCapability = capabilityRevision(current, this.deps.findBinary);
        if (
          catalogRevision(current, this.deps.findBinary) !== revision ||
          currentCapability !== capabilityAtStart
        ) {
          // Credentials, profile membership or the binary changed while the
          // read was pending. Never stamp old data with the new revision.
          if (currentCapability !== this.loadedCapabilityRevision) this.models = [];
          this.modelDiscoveryError =
            'Freebuff changed while its model catalog was being read. Refresh model discovery.';
          return this.models;
        }
        const observations = results.map((result, index) =>
          result.status === 'fulfilled'
            ? result.value
            : {
                account: accounts[index]!,
                models: [],
                degraded: true,
                notice: 'An installed CLI catalog could not be read',
              },
        );
        const loaded = this.projectPicker(current, observations, generation, false);
        providerLog.info(
          {
            provider: 'freebuff',
            models: loaded.map((model) => ({
              model: model.apiModelId,
              account: model.accountId,
              vision: model.supportsAttachments === true,
            })),
          },
          'Loaded Freebuff CLI and account model capabilities',
        );
        return loaded;
      })
      .finally(() => {
        this.refreshInFlight = null;
        this.forcedRefreshRevision = null;
      });
    return this.refreshInFlight;
  }

  /**
   * Outer turn wrapper: runs one PTY attempt, and on a Codebuff 410 retirement
   * performs a forced runtime update outside the attempt timer, then reruns the
   * attempt exactly once. Never loops, and never retries after content or tool
   * evidence was already emitted.
   *
   * A session that ends mid-turn is different: a new one is started and the
   * turn continues from the work already done, as many times as it takes.
   */
  async *streamResponse(request: StreamRequest): AsyncGenerator<ProviderEvent> {
    let emittedPayload = false;
    let retried = false;
    let barrenRestarts = 0;
    let connectionRetries = 0;
    let totalRecoveryAttempts = 0;
    let accountId = request.accountId ?? this.config.activeAccountId;
    let current = request;
    const progress: FreebuffContinuationStep[] = [];
    for (;;) {
      const state: FreebuffAttemptState = { accountId };
      const before = progress.length;
      const beforeLastLen = progress.at(-1)?.text.length ?? 0;
      for await (const event of this.streamFreebuffAttempt(current, state)) {
        if (event.type === 'content_delta') {
          emittedPayload = true;
          const chunk = event.content ?? '';
          if (chunk) {
            const last = progress.at(-1);
            if (last?.kind === 'text') {
              last.text += chunk;
            } else {
              progress.push({ kind: 'text', text: chunk });
            }
          }
        }
        if (event.type === 'tool_executed') {
          emittedPayload = true;
          progress.push({
            kind: 'tool',
            text: `[tool ${event.toolName ?? 'unknown'}${event.isError ? ' failed' : ''}] ${(event.toolInput ?? '').slice(0, 600)} => ${(event.toolOutput ?? '').slice(0, 1_500)}`,
          });
        }
        // Only this adapter's continuation path carries completed work.
        // A registry replay would restart from the original, uncorrected input.
        yield event.type === 'error' && emittedPayload
          ? { ...event, errorTransient: false }
          : event;
      }
      accountId = state.accountId;
      if (state.sessionExpired) {
        totalRecoveryAttempts += 1;
        // A session that emitted partial output resets the barren counter, but
        // it still consumes from the shared total budget — the per-turn ceiling
        // prevents the partial-output feedback loop from running indefinitely.
        const madeProgress =
          progress.length > before || (progress.at(-1)?.text.length ?? 0) > beforeLastLen;
        barrenRestarts = madeProgress ? 0 : barrenRestarts + 1;
        if (
          barrenRestarts >= MAX_BARREN_SESSION_RESTARTS ||
          totalRecoveryAttempts >= MAX_TOTAL_RECOVERY_ATTEMPTS
        ) {
          const reason =
            totalRecoveryAttempts >= MAX_TOTAL_RECOVERY_ATTEMPTS &&
            barrenRestarts < MAX_BARREN_SESSION_RESTARTS
              ? `Freebuff kept losing its session after partial output (${totalRecoveryAttempts} recoveries). The upstream connection may be unstable; retry the turn.`
              : `Freebuff ended ${barrenRestarts} sessions in a row before doing any work. Check the account's Freebucks, then retry.`;
          yield { type: 'error', error: reason, errorTransient: false };
          return;
        }
        yield {
          type: 'waiting',
          waitingReason: 'The Freebuff session ended. Starting a new one and continuing…',
        };
        current = freebuffContinuationRequest(request, progress);
        continue;
      }
      if (state.connectionLost) {
        totalRecoveryAttempts += 1;
        if (
          connectionRetries >= MAX_CONNECTION_RETRIES ||
          totalRecoveryAttempts >= MAX_TOTAL_RECOVERY_ATTEMPTS
        ) {
          // Not transient: an outer same-model retry would restart from the
          // original request and repeat tool work that already happened.
          yield { type: 'error', error: state.connectionLost, errorTransient: false };
          return;
        }
        connectionRetries += 1;
        yield {
          type: 'waiting',
          waitingReason: `Freebuff lost its connection to the model. Retrying (${connectionRetries}/${MAX_CONNECTION_RETRIES})…`,
        };
        await waitForFreebuffPoll(this.deps.connectionRetryDelayMs, request.signal).catch(() => {});
        if (request.signal?.aborted) return;
        current = freebuffContinuationRequest(request, progress);
        continue;
      }
      const required = state.updateRequired;
      if (!required) return;
      const failed = required.version;
      const retired = `Codebuff has retired Freebuff ${failed ?? 'runtime'}.`;
      if (required.kind !== 'docker') {
        yield {
          type: 'error',
          errorTransient: false,
          error: `${retired} Update the selected native Freebuff installation and refresh its account catalog before retrying.`,
        };
        return;
      }
      if (retried || emittedPayload) {
        yield {
          type: 'error',
          errorTransient: false,
          error: `${retired} Koryphaios could not install a newer runtime: ${
            emittedPayload
              ? 'the turn had already produced output before the rejection'
              : 'the updated runtime was still rejected'
          }`,
        };
        return;
      }
      retried = true;
      // The update may take minutes; give the UI a live state instead of a hang.
      yield {
        type: 'waiting',
        waitingReason: 'Updating the Freebuff runtime to the latest release…',
      };
      // The build is coalesced and useful to the next turn: on cancellation we
      // return promptly but let it finish in the background.
      const update = this.deps.forceRuntimeUpdate(failed).then(
        (status) => ({ status }),
        (error: unknown) => ({ error }),
      );
      const abortWait = request.signal
        ? new Promise<'aborted'>((resolve) => {
            if (request.signal!.aborted) resolve('aborted');
            else
              request.signal!.addEventListener('abort', () => resolve('aborted'), {
                once: true,
              });
          })
        : undefined;
      const outcome = await Promise.race(abortWait ? [update, abortWait] : [update]);
      if (outcome === 'aborted') {
        yield { type: 'error', error: 'Freebuff PTY turn cancelled.' };
        return;
      }
      if ('error' in outcome) {
        const reason =
          outcome.error instanceof Error ? outcome.error.message.split('\n')[0]! : 'update failed';
        yield {
          type: 'error',
          error: `${retired} Koryphaios could not install a newer runtime: ${reason.slice(0, 240)}`,
        };
        return;
      }
      const updated = outcome.status;
      if (!failed || (updated.version && compareFreebuffVersions(updated.version, failed) > 0))
        continue;
      yield {
        type: 'error',
        error: `${retired} Koryphaios could not install a newer runtime: the update did not advance past v${failed}`,
      };
      return;
    }
  }

  private async *streamFreebuffAttempt(
    request: StreamRequest,
    state: FreebuffAttemptState,
  ): AsyncGenerator<ProviderEvent> {
    let runRoot = '';
    let runtime: FreebuffTurnRuntime | undefined;
    let prepared: Awaited<ReturnType<typeof prepareFreebuffBridge>> | undefined;
    let lease: ReturnType<typeof createKoryBridgeGrantLease> | undefined;
    let runtimeCleanup: Promise<void> | undefined;
    const stopRuntime = () => (runtimeCleanup ??= runtime?.cleanup());
    // The account live-session lease, held for the whole attempt once won.
    let releaseSlot: (() => void) | undefined;
    // Mirrors the won slot account so the finally path can drop the countdown row.
    let slotAccountId: string | undefined;
    const pendingToolCalls = new Map<string, Record<string, unknown>>();
    let phase = 'runtime readiness';
    const role = request.harnessRole ?? 'manager';
    const timeout = new AbortController();
    const signal = request.signal
      ? AbortSignal.any([request.signal, timeout.signal])
      : timeout.signal;
    const requestedLimit = Number(request.sandbox?.maxRuntimeSeconds);
    // Only an explicit sandbox limit bounds a turn.
    const runtimeMs =
      Number.isFinite(requestedLimit) && requestedLimit > 0 ? requestedLimit * 1000 : undefined;
    const attemptStartedAt = Date.now();
    // Last sign of life inside the TUI: meaningful request or tool progress, live chat
    // growth, or the bridge becoming ready. The idle check in the poll loops
    // measures active time (host freezes do not spend it), matching the other
    // deadlines in this adapter.
    let lastActivityAt = attemptStartedAt;
    let waitingDetail = '';
    const noteActivity = () => {
      lastActivityAt = Date.now();
      waitingDetail = '';
    };
    // The turn's runtime limit is active time, not wall time. A Mac that stops
    // scheduling this process for minutes froze the TUI poll loop; charging
    // that gap to the turn killed turns that had done nothing wrong. Each fire
    // re-arms with the stall time subtracted, so only real work spends it.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const armTurnDeadline = () => {
      if (!runtimeMs) return;
      const remaining = runtimeMs - activeElapsedMs(attemptStartedAt);
      if (remaining <= 0) {
        timeout.abort();
        return;
      }
      timer = setTimeout(armTurnDeadline, Math.min(remaining, 30_000));
    };
    armTurnDeadline();
    // Shared with the finally path: the graceful exit runs at most once.
    let gracefulExit: Promise<void> | undefined;
    const releaseSession = (timeoutMs = 3_000) =>
      (gracefulExit ??= gracefulFreebuffTuiExit(runtime, timeoutMs));
    const onAbort = () => {
      // Give the TUI's clean-exit path a bounded chance before the forced
      // teardown; cancellation itself stays prompt.
      void (async () => {
        await releaseSession().catch(() => {});
        await stopRuntime()?.catch(() => {});
      })();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    // Pre-submission stage heartbeats: the startup/prompt/image waits are
    // plain awaits between yields, so without this the user sees silence
    // (and the manager idle clock runs down) for the whole startup. The
    // waits record their stage through onStage; withHeartbeats races the
    // wait against a short poll and re-emits the latest stage as a waiting
    // event on the heartbeat cadence.
    let pendingStage: string | undefined;
    const onStage: FreebuffStageHook = (stage) => {
      pendingStage = stage;
    };
    const stageWaitingReasons = new Map([
      ['queued', 'Freebuff is queued for model session capacity…'],
      ['prompt', 'Freebuff is receiving your prompt…'],
      ['image', 'Freebuff is attaching your image…'],
      ['runtime', 'Freebuff is checking its local runtime…'],
      ['credentials', 'Freebuff is preparing your CLI login. Check for a permission prompt…'],
      ['bridge-stage', 'Freebuff is preparing its Kory tools…'],
      ['starting', 'Freebuff is starting its session…'],
      ['models', 'Freebuff is checking the selected account’s model access…'],
      ['isolated', 'Freebuff is preparing its isolated session…'],
      ['bridge-probe', 'Freebuff is checking its Kory tools…'],
    ]);
    const selfRef = this;
    async function* withHeartbeats<T>(
      pending: Promise<T>,
      fallbackStage: string,
      options: { trackStage?: boolean; finishOnAbort?: boolean } = {},
    ): AsyncGenerator<ProviderEvent, T> {
      let settled = false;
      const tracked = pending.then(
        (value) => {
          settled = true;
          return value;
        },
        (error: unknown) => {
          settled = true;
          throw error;
        },
      );
      // Swallow the tracked rejection until the final await surfaces it, so
      // the race loop never produces an unhandled rejection.
      tracked.catch(() => {});
      let lastYieldAt = 0;
      while (!settled) {
        if (signal.aborted && options.finishOnAbort) return await tracked;
        const outcome = await Promise.race([
          tracked.then(
            () => 'done' as const,
            () => 'done' as const,
          ),
          waitForFreebuffPoll(
            Math.min(selfRef.deps.waitingHeartbeatMs, 1_000),
            options.finishOnAbort ? undefined : signal,
          ).then(() => 'tick' as const),
        ]);
        if (outcome === 'done' || settled) break;
        if (Date.now() - lastYieldAt < Math.min(selfRef.deps.waitingHeartbeatMs, 5_000)) continue;
        lastYieldAt = Date.now();
        const currentStage =
          options.trackStage === false ? fallbackStage : (pendingStage ?? fallbackStage);
        yield {
          type: 'waiting',
          waitingReason:
            stageWaitingReasons.get(currentStage) ?? 'Freebuff is starting its session…',
        };
      }
      return await tracked;
    }
    let attemptVersion: string | undefined;
    let attemptKind: 'native' | 'docker' | undefined;
    try {
      checkAbort(signal);
      if (!this.config.disabled) {
        yield* withHeartbeats(this.deps.refreshRuntimeStatus(), 'runtime', { trackStage: false });
      }
      this.deps.scheduleRuntimeUpdate();
      attemptVersion = this.deps.runtimeStatus().version;
      checkAbort(signal);
      if (!this.isAvailable()) {
        yield { type: 'error', error: FREEBUFF_PTY_UNAVAILABLE_ERROR };
        return;
      }
      if (!request.sessionId?.trim()) {
        yield {
          type: 'error',
          error:
            'Freebuff PTY turns require a Koryphaios session so MCP tools can be scoped and authenticated.',
        };
        return;
      }

      const requestedSelection = parseModelSelection(request.model);
      const effectiveAccountId = state.accountId;
      const accounts = this.deps.discoverAccounts();
      const pinnedProfile = requestedSelection.profileDir
        ? resolve(requestedSelection.profileDir)
        : undefined;
      const pinnedAccounts = accounts.filter(
        (candidate) =>
          (!effectiveAccountId || candidate.id === effectiveAccountId) &&
          (!pinnedProfile || resolve(candidate.profileDir) === pinnedProfile),
      );
      if ((effectiveAccountId || pinnedProfile) && pinnedAccounts.length === 0) {
        yield {
          type: 'error',
          error:
            'The selected Freebuff model and account no longer match a signed-in profile. Choose a model from the intended account and retry.',
        };
        return;
      }
      const pickerGeneration = this.picker.begin();
      const revision = catalogRevision(pinnedAccounts, this.deps.findBinary);
      const verified = yield* withHeartbeats(
        Promise.all(
          pinnedAccounts.map((candidate) =>
            this.readAccountModels(candidate, accounts.length > 1, 'turn').catch(
              (): FreebuffAccountModels => ({
                degraded: true,
                account: candidate,
                models: [],
                notice: 'The installed Freebuff CLI catalog could not be read',
              }),
            ),
          ),
        ),
        'models',
        { trackStage: false },
      );
      checkAbort(signal);
      const currentAccounts = this.deps.discoverAccounts();
      if (
        !revision ||
        accounts.length !== currentAccounts.length ||
        revision !== catalogRevision(pinnedAccounts, this.deps.findBinary) ||
        pinnedAccounts.some(
          (profile) =>
            !currentAccounts.some(
              (current) =>
                current.id === profile.id &&
                current.profileDir === profile.profileDir &&
                current.fingerprintId === profile.fingerprintId,
            ),
        )
      ) {
        yield {
          type: 'error',
          error:
            'Freebuff changed while checking model access. Refresh the selected account and retry.',
        };
        return;
      }
      // Publish even a rejected selection, before admission. The selected
      // handle stays private to this read. A slower snapshot cannot re-add
      // a model another check has already removed.
      const projected = this.projectPicker(currentAccounts, verified, pickerGeneration, true);
      const candidates = verified.filter(
        ({ account, models }) =>
          models.some((model) => model.apiModelId === requestedSelection.modelId) &&
          projected.some(
            (model) =>
              model.accountId === account.id && model.apiModelId === requestedSelection.modelId,
          ),
      );
      if (candidates.length > 1) {
        yield {
          type: 'error',
          error:
            'More than one Freebuff account offers this saved model. Choose the model under the account you intend to use.',
        };
        return;
      }
      const selected = candidates[0];
      if (!selected) {
        yield {
          type: 'error',
          error:
            verified.find((entry) => entry.notice)?.notice ??
            'The selected model is not available in this Freebuff account catalog. Refresh models or choose another model.',
        };
        return;
      }
      const { account, handles } = selected;
      if (this.deps.runtimeStatus().kind==='native' && (!selected.nativeArtifact||!selected.nativeVersion)) {
        yield {type:'error',error:'Freebuff could not verify the selected native account executable. Refresh the account and retry.'};
        return;
      }
      attemptKind = selected.nativeArtifact ? 'native' : 'docker';
      if (attemptKind === 'native') attemptVersion = selected.nativeVersion;
      let availableModels = selected.models;
      if (requestedSelection.modelId !== FREEBUFF_CLI_DEFAULT_MODEL_ID && selected.degraded) {
        yield {
          type: 'error',
          error:
            'Freebuff could not verify the selected account’s model access. Refresh models and retry once the account catalog loads.',
        };
        return;
      }
      state.accountId = account.id;
      const selectedRevision = catalogRevision([account], this.deps.findBinary);

      // A freshly reported zero balance blocks paid models before we start the
      // TUI. Missing or stale billing data still leaves the CLI authoritative.
      const checkBalance = () => {
        const selectionIsFree = availableModels.some(
          (model) =>
            model.apiModelId === requestedSelection.modelId &&
            model.accountId === account.id &&
            model.freebuckCost === 0,
        );
        return selectionIsFree
          ? undefined
          : freebuffAccountBalanceError(this.deps.peekAccountSnapshot(account.profileDir));
      };
      const balanceError = checkBalance();
      if (balanceError) {
        yield { type: 'error', error: balanceError };
        return;
      }

      // Serialize on this account's one session slot. Wait for that slot on a
      // single FIFO reservation; a different account never substitutes for it.
      const acquireSlot = (waitTimeoutMs?: number) =>
        this.deps.acquireSessionSlot(account.id, {
          sessionId: request.sessionId!,
          role,
          signal,
          ...(waitTimeoutMs !== undefined ? { waitTimeoutMs } : {}),
        });
      const isDeadlock = (error: FreebuffSessionSlotError) => {
        const holder = error.holder ?? this.deps.peekSessionSlot(account.id);
        return (
          error.reason === 'deadlock' ||
          (holder?.sessionId === request.sessionId && holder?.role === 'manager')
        );
      };
      let waitedForSlot = false;
      try {
        releaseSlot = await acquireSlot();
      } catch (error) {
        if (!(error instanceof FreebuffSessionSlotError)) throw error;
        if (isDeadlock(error)) {
          yield { type: 'error', error: FREEBUFF_MANAGER_SLOT_DEADLOCK };
          return;
        }
        waitedForSlot = true;
        const slotWaiting = {
          type: 'waiting' as const,
          waitingReason: "Waiting for the Freebuff account's live session…",
        };
        yield slotWaiting;
        const slotWaitMs = runtimeMs
          ? Math.max(
              1,
              Math.min(this.deps.queueWaitTimeoutMs, runtimeMs - activeElapsedMs(attemptStartedAt)),
            )
          : this.deps.queueWaitTimeoutMs;
        const acquirePromise = acquireSlot(slotWaitMs).then((release) => {
          if (signal.aborted) {
            release();
            checkAbort(signal);
          }
          return release;
        });
        try {
          while (!releaseSlot) {
            const outcome = await Promise.race([
              acquirePromise,
              waitForFreebuffPoll(this.deps.waitingHeartbeatMs, signal).then(() => null),
            ]);
            if (outcome) releaseSlot = outcome;
            else yield slotWaiting;
          }
        } catch (waitError) {
          if (!(waitError instanceof FreebuffSessionSlotError)) throw waitError;
          // One immediate recheck covers a release exactly at the deadline.
          let finalError = waitError;
          if (waitError.reason === 'timeout') {
            try {
              releaseSlot = await acquireSlot();
            } catch (retryError) {
              if (!(retryError instanceof FreebuffSessionSlotError)) throw retryError;
              finalError = retryError;
            }
          }
          if (!releaseSlot) {
            yield isDeadlock(finalError)
              ? { type: 'error', error: FREEBUFF_MANAGER_SLOT_DEADLOCK }
              : { type: 'error', error: FREEBUFF_SESSION_SLOT_BUSY, errorTransient: true };
            return;
          }
        }
      }
      noteActivity();
      slotAccountId = account.id;
      // A long slot wait can span a login change in the same profile directory.
      // Never stage new credentials using the previous login's verified handle.
      if (
        !selectedRevision ||
        selectedRevision !== catalogRevision([account], this.deps.findBinary)
      ) {
        yield {
          type: 'error',
          error: 'Freebuff changed while waiting for this account. Refresh the account and retry.',
        };
        return;
      }
      // A held slot can outlast the catalog or the user's plan. Recheck just
      // this profile after a wait, before staging credentials or a runtime.
      // A fresh price or context limit can change, but the route must not.
      if (
        waitedForSlot &&
        handles &&
        requestedSelection.modelId !== FREEBUFF_CLI_DEFAULT_MODEL_ID
      ) {
        const generation = this.picker.begin();
        const afterWait = yield* withHeartbeats(
          this.readAccountModels(account, accounts.length > 1, 'turn'),
          'models',
          { trackStage: false },
        );
        checkAbort(signal);
        const active = this.deps.discoverAccounts();
        if (
          active.length !== accounts.length ||
          !active.some(
            (entry) =>
              entry.id === account.id &&
              entry.profileDir === account.profileDir &&
              entry.fingerprintId === account.fingerprintId,
          ) ||
          selectedRevision !== catalogRevision([account], this.deps.findBinary)
        ) {
          yield {
            type: 'error',
            error:
              'Freebuff changed while waiting for this account. Refresh the account and retry.',
          };
          return;
        }
        const current = this.projectPicker(active, [afterWait], generation, true);
        const modelId = requestedSelection.modelId;
        if (
          afterWait.degraded ||
          (selected.nativeArtifact && (!sameNativeFreebuffArtifact(selected.nativeArtifact,afterWait.nativeArtifact)||selected.nativeVersion!==afterWait.nativeVersion)) ||
          !afterWait.handles?.has(modelId) ||
          afterWait.handles.get(modelId) !== handles.get(modelId) ||
          !current.some((model) => model.accountId === account.id && model.apiModelId === modelId)
        ) {
          yield {
            type: 'error',
            error:
              'The selected Freebuff model could not be verified after the wait. Refresh models and review your selection before retrying.',
            errorTransient: false,
          };
          return;
        }
        availableModels = afterWait.models;
        const updatedBalanceError = checkBalance();
        if (updatedBalanceError) {
          yield { type: 'error', error: updatedBalanceError };
          return;
        }
      }
      // The per-turn deadline budget runs from the attempt start (slot queuing
      // included), so surface the same clock the abort timer enforces.
      activeFreebuffTurns.set(account.id, {
        accountId: account.id,
        sessionId: request.sessionId,
        role,
        startedAt: attemptStartedAt,
        deadlineAt: runtimeMs ? attemptStartedAt + runtimeMs : Number.MAX_SAFE_INTEGER,
      });

      // The turn's own verified window is the budget authority: the manager's
      // projection already sized the canonical history to it, and this adapter
      // is the last defense for turns that bypassed projection (workers,
      // critics, unknown-window routes).
      const selectedModelDef = availableModels.find(
        (model) =>
          model.apiModelId === requestedSelection.modelId && model.accountId === account.id,
      );
      const turnWindow = selectedModelDef?.contextWindow ?? FREEBUFF_DEFAULT_FALLBACK_WINDOW_TOKENS;
      // The installed CLI caps a new message at min(128k, its operative model
      // window). Its compaction limit is narrower than the advertised window
      // on some rows, so budget against the smaller one.
      const cliWindow = Math.min(
        turnWindow,
        freebuffCliWindowLimitForModel(selectedModelDef) ?? turnWindow,
      );
      const turnSystemPrompt = sanitizeFreebuffPasteText(request.systemPrompt ?? '').trim();
      let turn: FreebuffPtyTurn;
      try {
        turn = buildFreebuffPtyTurn(turnSystemPrompt, request.messages, cliWindow);
      } catch {
        yield {
          type: 'error',
          error: 'Freebuff PTY received unsupported or invalid message content.',
        };
        return;
      }
      if (!turn.prompt.trim()) {
        yield { type: 'error', error: 'Freebuff: empty prompt' };
        return;
      }
      if (
        turn.images.length &&
        !userConfirmedImageInput(this, request) &&
        !availableModels.some(
          (model) => model.id === request.model && model.supportsAttachments === true,
        )
      ) {
        yield {
          type: 'error',
          error: 'Freebuff cannot verify image support for this CLI model selection.',
        };
        return;
      }

      const selection = requestedSelection;
      // The slot recheck can refuse a changed handle but cannot replace it.
      const expectedModel = handles?.get(selection.modelId) ?? selection.modelId;
      if (
        request.reasoningLevel &&
        selectedModelDef?.reasoningLevels?.length &&
        !selectedModelDef.reasoningLevels.includes(request.reasoningLevel)
      ) {
        yield {
          type: 'error',
          error: 'The selected Freebuff model does not support this reasoning level.',
        };
        return;
      }
      const sourceBinary = this.deps.findBinary(account.profileDir);
      if (!sourceBinary) {
        yield {
          type: 'error',
          error:
            'Freebuff native launcher is missing. Run the freebuff installer once, then reconnect.',
        };
        return;
      }

      phase = 'private workspace setup';
      checkAbort(signal);
      runRoot = this.deps.createRunRoot();
      const runHome = join(runRoot, 'home');
      const workspace = join(runRoot, 'workspace');
      const privateTmp = join(runRoot, 'tmp');
      for (const dir of [runRoot, runHome, workspace, privateTmp, join(workspace, '.agents')]) {
        ensureManagedCliDirectory(dir);
      }

      const settingsTarget = join(runHome, '.config', 'manicode', 'settings.json');
      phase = 'CLI login access';
      try {
        // Modern CLI profiles reference Freebuff's own Keychain entry. Resolve
        // only that entry into this fresh 0600 per-turn copy, never into an SDK key.
        yield* withHeartbeats(
          this.deps.materializeCredentials({ profileDir: account.profileDir, runHome, signal }),
          'credentials',
          { trackStage: false, finishOnAbort: true },
        );
      } catch {
        checkAbort(signal);
        throw new FreebuffPtyError(
          'Freebuff CLI login could not be prepared. Unlock the macOS login keychain and allow access to the Freebuff CLI item if prompted, or run "freebuff login" in the selected profile and retry.',
        );
      }
      phase = 'CLI model settings';
      const sourceSettings = join(account.profileDir, 'settings.json');
      const settings = existsSync(sourceSettings)
        ? JSON.parse(readFileSync(sourceSettings, 'utf8'))
        : {};
      writeManagedCliFile(
        settingsTarget,
        JSON.stringify(
          buildFreebuffTurnSettings(
            settings,
            selection.modelId,
            selectedModelDef?.reasoningLevels?.includes(request.reasoningLevel ?? '')
              ? request.reasoningLevel
              : undefined,
          ),
        ),
      );

      phase = 'bridge grant setup';
      lease = this.deps.createLease(request.sessionId, role);
      const bridge = this.deps.getBridge('freebuff');
      const bridgeContext = {
        provider: 'freebuff' as const,
        role,
        sandbox: request.sandbox,
        workingDirectory: request.workingDirectory?.trim() || process.cwd(),
        sessionId: request.sessionId,
        systemPrompt: request.systemPrompt,
        tools: request.tools ?? [],
        promptManifestHash: request.promptManifestHash,
        taskContractHash: request.taskContractHash,
        bridgeGrantLease: lease,
      };

      checkAbort(signal);
      phase = 'isolated runtime setup';
      // The creation call owns a container until it returns. Await it on abort
      // so the finally path can always tear down even a late acquisition.
      runtime = yield* withHeartbeats(
        this.deps.createRuntime({
          runRoot,
          runHome,
          workspace,
          privateTmp,
          sourceBinary,
          ...(selected.nativeArtifact&&selected.nativeVersion?{
            expectedNativeArtifact:selected.nativeArtifact,expectedNativeVersion:selected.nativeVersion
          }:{}),
          // Inference always needs outbound network; native filesystem access remains confined.
          allowNetwork: true,
          env: buildProviderCliEnv(
            'freebuff',
            {
              HOME: runHome,
              USERPROFILE: runHome,
              XDG_CONFIG_HOME: join(runHome, '.config'),
              XDG_CACHE_HOME: join(runHome, '.cache'),
              XDG_DATA_HOME: join(runHome, '.local', 'share'),
              XDG_STATE_HOME: join(runHome, '.local', 'state'),
              TMPDIR: privateTmp,
              TERM: 'xterm-256color',
            },
            {},
          ),
        }),
        'isolated',
        { trackStage: false, finishOnAbort: true },
      );
      checkAbort(signal);
      const tmux: FreebuffTmux = async (args) => {
        checkAbort(signal);
        const result = await runtime!.tmux(args);
        checkAbort(signal);
        return result;
      };
      const session = runtime.session;
      const buffer = `${session}-prompt`;
      phase = 'bridge configuration';
      const servers = bridge?.buildMcpConfig(bridgeContext);
      if (!servers?.length)
        throw new FreebuffPtyError('Kory MCP bridge configuration is unavailable');
      if (runtime.kind !== attemptKind) throw new Error('Freebuff execution runtime changed after account admission.');
      phase = 'private bridge preparation';
      prepared = yield* withHeartbeats(
        this.deps.prepareBridge({
          runRoot,
          servers,
          bunBinary: runtime.bunBinary,
          runtimeKind: runtime.kind,
          hostGateway: runtime.hostGateway,
          signal,
        }),
        'bridge-stage',
        { trackStage: false, finishOnAbort: true },
      );
      checkAbort(signal);
      phase = 'managed MCP configuration file';
      writeManagedCliFile(
        join(workspace, '.agents', 'mcp.json'),
        JSON.stringify(serializeKoryMcpServers(prepared.servers), null, 2),
      );
      phase = 'managed bridge rules';
      const rules = bridge?.buildRules(bridgeContext) ?? [];
      for (const rule of rules) {
        const target = join(workspace, basename(rule.path));
        writeManagedCliFile(target, rule.content);
      }
      phase = 'transport prompt construction';
      const transportWrapper = [
        ...freebuffTransportInstructions(
          request.systemPrompt ?? '',
          bridge?.buildAgentConfig(bridgeContext)?.systemInstructions ?? [],
        ),
        'The connected Kory MCP server tools/list catalog defines available tools. Native Freebuff tools affect only this disposable transport workspace, which is mounted read-only for the turn; use Kory MCP tools for the actual session workspace.',
      ]
        .filter(Boolean)
        .join('\n\n');
      const wrapperReserve = freebuffTransportReserveTokens(transportWrapper);
      const newMessageLimit = freebuffNewMessageLimitTokens(cliWindow);
      let transportPrompt = [transportWrapper, turn.prompt].filter(Boolean).join('\n\n');
      let messageTokens = freebuffNewMessageTokenCost(transportPrompt, turn.images.length);
      if (messageTokens > newMessageLimit) {
        // The wrapper was larger than the initial fit assumed; refit with its
        // measured cost so the exact pasted message stays under the CLI cap.
        try {
          turn = buildFreebuffPtyTurn(
            turnSystemPrompt,
            request.messages,
            cliWindow,
            wrapperReserve + (messageTokens - newMessageLimit) + 64,
          );
        } catch {
          yield {
            type: 'error',
            error: 'Freebuff PTY received unsupported or invalid message content.',
          };
          return;
        }
        transportPrompt = [transportWrapper, turn.prompt].filter(Boolean).join('\n\n');
        messageTokens = freebuffNewMessageTokenCost(transportPrompt, turn.images.length);
      }
      if (messageTokens > newMessageLimit) {
        yield {
          type: 'error',
          error:
            'Freebuff cannot fit this conversation and its attachments under the CLI 128,000-token new-message limit. Remove some attachments or start a new chat.',
        };
        return;
      }
      phase = 'transport input staging';
      if (turn.overflow) {
        writeManagedCliFile(join(workspace, FREEBUFF_OVERFLOW_FILENAME), turn.overflow);
      }
      const imagePaths = materializeFreebuffImages(turn.images, workspace);
      const promptPath = join(runRoot, 'prompt.txt');
      // Older history that cannot fit in one new message travels as separate
      // background messages in the same CLI conversation, each under the CLI
      // limit, so the model still sees it in context instead of only on disk.
      const plannedContextMessages = turn.contextMessages ?? [];
      const contextMessages = plannedContextMessages.every(
        (text) => freebuffNewMessageTokenCost(text) <= newMessageLimit,
      )
        ? plannedContextMessages
        : [];
      const submissionPrompts = [...contextMessages, transportPrompt];
      const lastSubmission = submissionPrompts.length - 1;
      const submissionPaths = submissionPrompts.map((_, index) =>
        index === lastSubmission ? promptPath : join(runRoot, `context-${index + 1}.txt`),
      );
      for (let index = 0; index < lastSubmission; index += 1) {
        writeManagedCliFile(submissionPaths[index]!, submissionPrompts[index]!);
      }
      writeManagedCliFile(promptPath, transportPrompt);

      phase = 'bridge catalog readiness';
      // The signed catalog prefetch is idempotent; the intermittent in-container
      // exec SIGKILL (137) gets exactly one retry.
      try {
        const acknowledgment = yield* withHeartbeats(
          retryOnceOnExec137(() =>
            runtime!.exec(runtime!.bunBinary, prepared!.probeArgs, { timeout: 35_000 }),
          ),
          'bridge-probe',
          { trackStage: false, finishOnAbort: true },
        );
        checkAbort(signal);
        requireFreebuffCatalogReadyAck(acknowledgment);
      } catch (error) {
        // A cold in-container exec can time out or be SIGKILLed (137) before
        // anything was submitted; a fresh attempt runs warm. Other catalog
        // failures keep the generic phase error and stay fail-closed here.
        const code = (error as { code?: unknown }).code;
        if (code === 'TIMEOUT' || code === 137) Object.assign(error as object, { transient: true });
        throw error;
      }
      checkAbort(signal);
      phase = 'TUI startup';
      yield* withHeartbeats(runtime.start(freebuffPrivateCliArgs(runRoot, workspace)), 'starting', {
        trackStage: false,
        finishOnAbort: true,
      });
      yield* withHeartbeats(
        waitForFreebuffStartup(
          tmux,
          session,
          signal,
          undefined,
          onStage,
          this.deps.queueWaitTimeoutMs,
        ),
        'starting',
      );
      const logsRoot = join(runHome, '.config', 'manicode', 'projects');
      const reasoning = new FreebuffReasoningTracker(
        (seen) => retryOnceOnExec137(() => this.deps.readChatBlocks(runtime!, logsRoot, seen)),
        (ms) => waitForFreebuffPoll(ms, signal),
      );
      const offsets = new Map<string, number>();
      const emittedTools = new Set<string>();
      const pendingToolResults = new Map<string, Record<string, unknown>>();
      let selectedModel: string | null = null;
      const verifyEachStep = selection.modelId !== FREEBUFF_CLI_DEFAULT_MODEL_ID;
      let verifyingOutput = false;
      let lastUpstreamError: FreebuffUpstreamError | null = null;
      let lastUpstreamErrorAt = 0;

      const usageByModel = new Map<string, number[]>();
      let emittedContent = false;
      let complete = false;
      let promptSubmitted = false;
      let currentSubmissionText = false;
      let submissionFinished = false;
      let submissionIndex = 0;
      let sessionConfirmationSent = false;
      let submissionResent = false;
      let submissionStartedAt = Date.now();
      // Latest waiting_room_queued row; the MCP-startup loop reads this as
      // waiting-room evidence alongside the pane text.
      let queuedRowsAt = 0;
      let verifiedImageCount = imagePaths.length === 0;
      const usage: FreebuffLogUsage = {
        finalContextTokens: 0,
        inputTokensProcessed: 0,
        requestCount: 0,
        requestInputTokens: [],
      };
      const self = this;
      phase = 'prompt submission';
      // Freebuff removes its old /image slash command from the free surface,
      // but its real OpenTUI paste handler accepts a single existing image
      // path, processes it, and adds a native pending image. Drive that path
      // through tmux, then wait until its own `processing…` state clears before
      // submitting the text prompt. Images belong only to the final message.
      const submitCurrentPrompt = async function* (): AsyncGenerator<ProviderEvent> {
        const isFinalSubmission = submissionIndex === lastSubmission;
        if (isFinalSubmission) {
          for (let index = 0; index < imagePaths.length; index += 1) {
            const imagePath = imagePaths[index]!;
            const pathInput = join(runRoot, `image-path-${index + 1}.txt`);
            // The TUI resolves pasted paths against --cwd. A basename avoids any
            // mismatch between host and bubblewrap mount prefixes.
            writeManagedCliFile(pathInput, basename(imagePath));
            await tmux(['load-buffer', '-b', buffer, pathInput]);
            await pasteFreebuffBuffer(tmux, session, buffer);
            const filename = basename(imagePath);
            yield* withHeartbeats(
              waitForFreebuffImageReady(tmux, session, filename, signal, onStage),
              'image',
            );
          }
        }
        yield* withHeartbeats(
          pasteAndConfirmFreebuffPrompt(
            tmux,
            session,
            buffer,
            submissionPaths[submissionIndex]!,
            submissionPrompts[submissionIndex]!,
            signal,
            undefined,
            onStage,
          ),
          'prompt',
        );
      };
      yield* submitCurrentPrompt();
      // Establish history before Enter. A fast response after Enter otherwise
      // becomes part of the baseline and its first live blocks disappear.
      await reasoning.baseline();
      await tmux(['send-keys', '-t', session, 'Enter']);
      submissionStartedAt = Date.now();
      // A turn with no meaningful progress is hung once the idle
      // budget is spent, unless something legitimate is in flight: the
      // waiting room, the account slot queue, or an open tool call whose
      // result row has not landed yet (that includes a tool parked on the
      // user). Queue waits are bounded separately by the queue budget and
      // stay visible through waiting heartbeats.
      const assertTurnNotIdle = (queued: boolean, toolOpen = false) => {
        if (queued) return;
        const idleMs = self.deps.turnIdleTimeoutMs;
        if (
          lastUpstreamError &&
          (!toolOpen || lastUpstreamError.confirmedRootFailure) &&
          activeElapsedMs(Math.max(lastUpstreamErrorAt, lastActivityAt)) >=
            Math.min(FREEBUFF_UPSTREAM_ERROR_GRACE_MS, idleMs)
        ) {
          throwFreebuffUpstreamError(lastUpstreamError);
        }
        if (toolOpen || activeElapsedMs(lastActivityAt) <= idleMs) return;
        const label =
          idleMs >= 60_000
            ? `${Math.max(1, Math.round(idleMs / 60_000))} minutes`
            : `${Math.max(1, Math.round(idleMs / 1_000))} seconds`;
        const stage = promptSubmitted
          ? 'after receiving the prompt'
          : 'while acknowledging the prompt';
        // Enter was already sent. A fresh retry cannot know whether the CLI
        // reached side-effecting MCP work whose result never reached its log.
        throw new FreebuffPtyError(
          `Freebuff produced no activity for ${label} ${stage} and was stopped. Check the CLI’s session or retry the turn.`,
        );
      };
      const queuedTimeoutError = () =>
        Object.assign(
          new FreebuffPtyError(
            'Freebuff stayed queued for model session capacity beyond the queue wait limit. Retry the turn, or pick another provider if it persists.',
          ),
          { transient: true },
        );
      let lastWaitingAt = 0;
      const progressWaiting = (detail: string, repeat = true): ProviderEvent | undefined => {
        const delay = Math.min(5_000, self.deps.waitingHeartbeatMs);
        if (detail !== waitingDetail && activeElapsedMs(lastActivityAt) < delay) return;
        if (
          detail === waitingDetail &&
          (!repeat || activeElapsedMs(lastWaitingAt) < self.deps.waitingHeartbeatMs)
        )
          return;
        waitingDetail = detail;
        lastWaitingAt = Date.now();
        return { type: 'waiting', waitingReason: detail };
      };
      const processRows = async function* (
        rows: Record<string, unknown>[],
      ): AsyncGenerator<ProviderEvent> {
        for (const row of rows) {
          const msg = typeof row.msg === 'string' ? row.msg : '';
          const data =
            row.data && typeof row.data === 'object' ? (row.data as Record<string, unknown>) : {};
          if (freebuffUpdateRequiredFromRow(data, msg))
            throw new FreebuffUpdateRequiredError(
              'Codebuff requires a newer Freebuff runtime',
              attemptVersion,
            );
          // Server-side session lifecycle verdicts. A superseded turn is
          // transient (the account slot freed for a retry to reclaim); a
          // hard limit is not. Queued rows feed the waiting room state.
          const sessionErrorCode = freebuffSessionErrorCode(data);
          if (sessionErrorCode === 'session_expired') throw new FreebuffSessionExpiredError();
          if (sessionErrorCode === 'session_superseded') {
            throw Object.assign(
              new FreebuffSessionSlotBusyError(FREEBUFF_SESSION_SLOT_SUPERSEDED),
              {
                transient: true,
              },
            );
          }
          if (sessionErrorCode === 'session_limit_reached')
            throw new FreebuffSessionSlotBusyError(FREEBUFF_SESSION_SLOT_BUSY);
          if (sessionErrorCode === 'waiting_room_queued') queuedRowsAt = Date.now();
          const upstreamFailureRow =
            ['Error in AI SDK stream', 'Agent execution failed'].includes(msg) &&
            (data.agentId === undefined || data.agentId === 'main-agent');
          if (upstreamFailureRow) {
            const error = freebuffUpstreamError(data);
            if (error) {
              // A tool may be awaiting approval. Only an explicit root failure
              // can end that wait, never a nested or unattributed SDK error.
              const confirmedRootFailure =
                data.agentId === 'main-agent' && msg === 'Agent execution failed';
              if (confirmedRootFailure || !lastUpstreamError?.confirmedRootFailure) {
                if (confirmedRootFailure && !lastUpstreamError?.confirmedRootFailure)
                  lastUpstreamErrorAt = Date.now();
                lastUpstreamError = { ...error, confirmedRootFailure };
                lastUpstreamErrorAt ||= Date.now();
              }
            }
          }
          const loggedModel = typeof data.model === 'string' ? data.model : '';
          const requestContextTokens = freebuffUsageFromLogRow(row, loggedModel);
          if (loggedModel && requestContextTokens !== null) {
            noteActivity();
            const samples = usageByModel.get(loggedModel) ?? [];
            samples.push(requestContextTokens);
            usageByModel.set(loggedModel, samples);
          }
          const rootModel = freebuffSelectedModelFromLogRow(row);
          if (
            verifyEachStep &&
            !rootModel &&
            msg.startsWith('End agent ') &&
            data.agentId === 'main-agent'
          ) {
            throw new FreebuffPtyError(
              'Freebuff did not verify the requested model for this step. Refresh models and retry.',
            );
          }
          if (rootModel) {
            if (verifyEachStep && rootModel !== expectedModel) {
              const observedModel = [...(handles?.entries() ?? [])].find(
                ([, handle]) => handle === rootModel,
              )?.[0];
              throw new FreebuffPtyError(
                observedModel
                  ? `Freebuff CLI used ${observedModel} instead of the requested model. The CLI may have applied an account fallback; refresh models and reconnect.`
                  : 'Freebuff CLI did not use the requested model; refresh models and reconnect',
              );
            }
            if (selectedModel === null) noteActivity();
            selectedModel = rootModel;
            verifyingOutput = false;
          }
          if (msg === '[send-message] Sending message with sdk run config') {
            if (!promptSubmitted) noteActivity();
            promptSubmitted = true;
            const runConfig =
              data.runConfig && typeof data.runConfig === 'object'
                ? (data.runConfig as Record<string, unknown>)
                : {};
            const contentBlockCount = Number(runConfig.contentBlockCount);
            if (submissionIndex === lastSubmission) {
              if (imagePaths.length > 0 && contentBlockCount !== imagePaths.length) {
                throw new FreebuffPtyError(
                  'Freebuff TUI did not submit the expected image content blocks',
                );
              }
              if (contentBlockCount === imagePaths.length) verifiedImageCount = true;
            }
          }
          // log.jsonl has no reasoning; it precedes this step's text and tools.
          const isRootResponse =
            rootModel !== null || (!verifyEachStep && data.agentId === 'main-agent');
          const response = isRootResponse ? freebuffResponseFromLogRow(row) : null;
          // The live poll may already have streamed this step's text from the
          // chat file. The log row is authoritative, so `thought.text` carries
          // only its unseen tail instead of duplicating the answer.
          const thought = await reasoning.step(verifyEachStep && !rootModel ? null : row, response);
          const isFinalSubmission = submissionIndex === lastSubmission;
          if (thought.text.length > 0 || response?.trim()) currentSubmissionText = true;
          if (thought.lead.length > 0 || thought.text.length > 0 || response?.trim()) {
            noteActivity();
            if (!upstreamFailureRow && msg !== 'Main prompt finished') {
              lastUpstreamError = null;
              lastUpstreamErrorAt = 0;
            }
          }
          if (isFinalSubmission) {
            yield* thought.lead;
            // For a step row, `thought.text` owns the root answer entirely: the
            // whole response when nothing streamed live, else only its unseen
            // tail. Other rows (queued acks, retries) still publish their text.
            for (const event of thought.text) {
              emittedContent = true;
              yield event;
            }
            if (response?.trim() && !thought.settled) {
              emittedContent = true;
              yield { type: 'content_delta', content: response };
            }
          }
          const completion = freebuffCompletionFromLogRow(
            row,
            currentSubmissionText && selectedModel !== null,
          );
          if (completion === 'error') {
            if (lastUpstreamError) throwFreebuffUpstreamError(lastUpstreamError);
            throw new FreebuffPtyError('Freebuff main prompt returned an error or no output');
          }
          const pendingBefore = pendingToolCalls.size;
          const tools = freebuffToolEvents(
            data,
            pendingToolCalls,
            pendingToolResults,
            emittedTools,
          );
          if (pendingToolCalls.size > pendingBefore || tools.length > 0) noteActivity();
          for (const event of tools) {
            if (isFinalSubmission) yield* thought.beforeTool.get(event.toolCallId ?? '') ?? [];
            thought.beforeTool.delete(event.toolCallId ?? '');
            yield event;
          }
          // A call still waiting for its result must not swallow its reasoning.
          if (isFinalSubmission) {
            for (const events of thought.beforeTool.values()) yield* events;
          }
          if (completion === 'success') {
            if (isFinalSubmission) complete = true;
            else submissionFinished = true;
          }
        }
      };
      // The runtime can die between the liveness check and the row drain (the
      // TUI exits inside the container); both paths funnel here. Drain the
      // remaining rows through the SAME row processing — a turn that finishes
      // just as its TUI exits still yields its completion, a retired runtime
      // still reaches the self-heal, and a main-agent error still reports the
      // upstream message. Only a drain without any completion is dead.
      const drainDeadRuntime = async function* (): AsyncGenerator<ProviderEvent> {
        checkAbort(signal);
        const drained = await retryOnceOnExec137(() =>
          self.deps.readLogRows(runtime!, logsRoot, offsets),
        ).catch(() => [] as Record<string, unknown>[]);
        yield* processRows(drained);
        if (!complete)
          throw Object.assign(
            new FreebuffPtyError('Freebuff TUI exited before producing a completion event'),
            { transient: true },
          );
      };

      // The modern CLI can lazily discover MCP tools while constructing the
      // first agent request. Preflight the signed catalog before submission,
      // but wait for actual CLI bridge startup afterward to avoid a deadlock.
      // No completion/content is published until this additional proof exists.
      phase = 'CLI MCP startup';
      // Staging, container start and prompt submission already happened above
      // under their own bounded waits; the idle budget runs from submission.
      noteActivity();
      let bridgeStartedAt = Date.now();
      let sessionLostAt = 0;
      let queuedSinceAt = 0;
      let lastQueuedYieldAt = 0;
      let lastBridgeReadAt = 0;
      const waitingRoomEvents = function* (queued: boolean): Generator<ProviderEvent> {
        if (!queued) {
          if (queuedSinceAt) noteActivity();
          queuedSinceAt = 0;
          lastQueuedYieldAt = 0;
          return;
        }
        queuedSinceAt ||= Date.now();
        if (activeElapsedMs(queuedSinceAt) > self.deps.queueWaitTimeoutMs) {
          throw queuedTimeoutError();
        }
        if (
          !lastQueuedYieldAt ||
          activeElapsedMs(lastQueuedYieldAt) >= self.deps.waitingHeartbeatMs
        ) {
          lastQueuedYieldAt = Date.now();
          yield {
            type: 'waiting',
            waitingReason: 'Freebuff is queued for model session capacity…',
          };
        }
      };
      const preBridgeEvents: ProviderEvent[] = [];
      let preBridgeBytes = 0;
      const readBeforeBridge = async (events: AsyncGenerator<ProviderEvent>): Promise<void> => {
        for await (const event of events) {
          preBridgeBytes += Buffer.byteLength(JSON.stringify(event));
          if (preBridgeBytes > 1024 * 1024) {
            throw new FreebuffPtyError(
              'Freebuff produced output before verifying its Kory tools. The turn was stopped.',
            );
          }
          preBridgeEvents.push(event);
        }
      };
      while (!existsSync(prepared.readyPath)) {
        checkAbort(signal);
        if (activeElapsedMs(bridgeStartedAt) > 90_000) {
          throw Object.assign(
            new FreebuffPtyError('Freebuff TUI did not load the Kory MCP bridge'),
            { transient: true },
          );
        }
        try {
          await retryOnceOnExec137(() => tmux(['has-session', '-t', session]));
        } catch {
          await readBeforeBridge(drainDeadRuntime());
          // The drain may surface a completion, but a dead runtime can never
          // produce the MCP ready proof — fail fast instead of spinning out
          // the 90 s bridge-readiness timeout.
          if (!existsSync(prepared.readyPath))
            throw Object.assign(
              new FreebuffPtyError('Freebuff TUI exited before the Kory MCP bridge reported ready'),
              { transient: true },
            );
        }
        const pane = await retryOnceOnExec137(() =>
          tmux(['capture-pane', '-p', '-J', '-t', session]),
        );
        if (freebuffUpdateRequiredPane(pane))
          throw new FreebuffUpdateRequiredError(
            'Freebuff reported its runtime as retired',
            attemptVersion,
          );
        // A take-over prompt means someone else owns the live session. Never
        // confirm it — the other session would die. The failure stays
        // transient: a bounded retry can reclaim once the zombie session
        // clears server-side.
        if (freebuffTakeoverPrompt(pane))
          throw Object.assign(new FreebuffSessionSlotBusyError(FREEBUFF_SESSION_SLOT_BUSY), {
            transient: true,
          });
        const accountLimit = freebuffAccountLimitError(pane);
        if (accountLimit) throw new FreebuffPtyError(accountLimit);
        let pendingRows: Record<string, unknown>[] = [];
        if (Date.now() - lastBridgeReadAt >= 1_000 || freebuffSessionEndedPane(pane)) {
          lastBridgeReadAt = Date.now();
          pendingRows = await retryOnceOnExec137(() =>
            this.deps.readLogRows(runtime!, logsRoot, offsets),
          ).catch(() => []);
          await readBeforeBridge(processRows(pendingRows));
        }
        if (freebuffSessionEndedPane(pane) && !existsSync(prepared.readyPath)) {
          throw new FreebuffSessionExpiredError();
        }
        // The waiting room is a live hold, not a stuck turn: it yields once
        // per queued stretch, and both deadlines (bridge readiness and the
        // displaced-session grace) count only non-queued time.
        const queuedNow =
          freebuffSessionQueued(pane) ||
          (queuedRowsAt > 0 && activeElapsedMs(queuedRowsAt) < 15_000);
        if (queuedNow) {
          sessionLostAt = 0;
          bridgeStartedAt = Date.now();
        }
        yield* waitingRoomEvents(queuedNow);
        assertTurnNotIdle(queuedNow, pendingToolCalls.size > 0);
        if (!queuedNow) {
          const waiting = progressWaiting(
            promptSubmitted
              ? 'Freebuff is loading its Kory tools…'
              : 'Freebuff is acknowledging your prompt…',
          );
          if (waiting) yield waiting;
        }
        if (!sessionConfirmationSent && freebuffNeedsSessionConfirmation(pane)) {
          await tmux(['send-keys', '-t', session, 'Enter']);
          sessionConfirmationSent = true;
        }
        // A dialog can swallow the submission Enter: the prompt then sits in
        // the composer forever, the CLI never builds its first agent request,
        // and the bridge never starts. The log's send-message row is the
        // submission proof; the composer still holding the prompt is the
        // resubmit precondition — a cleared composer means Enter landed even
        // if the row has not flushed yet.
        if (!promptSubmitted && !queuedNow) {
          // A session displaced at startup never builds an agent request:
          // no send-message row, no bridge spawn, no ready marker. The
          // 'session over' row is also a benign join artifact, so only the
          // persistent no-submission case is fatal — fail fast with the
          // real cause rather than the generic readiness timeout. While the
          // session is merely queued this check must not fire at all.
          if (
            !sessionLostAt &&
            pendingRows.some(
              (row) => typeof row.msg === 'string' && /session over; holding queued/i.test(row.msg),
            )
          )
            sessionLostAt = Date.now();
          if (sessionLostAt && activeElapsedMs(sessionLostAt) > this.deps.sessionLostGraceMs) {
            throw Object.assign(
              new FreebuffPtyError(
                'Freebuff session ended before the Kory MCP bridge reported ready',
              ),
              { transient: true },
            );
          }
          if (
            !submissionResent &&
            (sessionConfirmationSent || activeElapsedMs(bridgeStartedAt) > 15_000)
          ) {
            const composer = await retryOnceOnExec137(() =>
              tmux(['capture-pane', '-p', '-J', '-t', session]),
            );
            if (freebuffPromptReady(composer, submissionPrompts[submissionIndex]!)) {
              await tmux(['send-keys', '-t', session, 'Enter']);
              submissionResent = true;
            }
          }
        }
        await waitForFreebuffPoll(250, signal);
      }
      yield* preBridgeEvents;

      phase = 'turn completion';
      noteActivity();
      let paneQueued = false;
      let lastSessionCheck = 0;
      let lastLiveReadAt = 0;

      // After a background history message finishes, wait for the TUI composer
      // to return, then paste the next message in the same CLI conversation.
      const waitForComposerReady = async (): Promise<void> => {
        const startedAt = Date.now();
        while (activeElapsedMs(startedAt) < 30_000) {
          checkAbort(signal);
          const pane = await retryOnceOnExec137(() =>
            tmux(['capture-pane', '-p', '-J', '-t', session]),
          );
          onStage?.('prompt');
          if (freebuffUpdateRequiredPane(pane))
            throw new FreebuffUpdateRequiredError(
              'Freebuff reported its runtime as retired',
              attemptVersion,
            );
          if (freebuffTakeoverPrompt(pane))
            throw Object.assign(new FreebuffSessionSlotBusyError(FREEBUFF_SESSION_SLOT_BUSY), {
              transient: true,
            });
          const accountLimit = freebuffAccountLimitError(pane);
          if (accountLimit) throw new FreebuffPtyError(accountLimit);
          if (freebuffStartupState(pane) === 'ready' && !freebuffSessionQueued(pane)) return;
          await waitForFreebuffPoll(150, signal);
        }
        throw Object.assign(
          new FreebuffPtyError('Freebuff TUI did not return to its composer for the next message'),
          { transient: true },
        );
      };
      const advanceSubmission = async function* (): AsyncGenerator<ProviderEvent> {
        submissionIndex += 1;
        promptSubmitted = false;
        currentSubmissionText = false;
        sessionConfirmationSent = false;
        submissionResent = false;
        submissionFinished = false;
        phase = 'prompt submission';
        noteActivity();
        yield* withHeartbeats(waitForComposerReady(), 'prompt');
        yield* submitCurrentPrompt();
        await tmux(['send-keys', '-t', session, 'Enter']);
        submissionStartedAt = Date.now();
      };

      while (!complete) {
        checkAbort(signal);
        if (submissionFinished) {
          yield* advanceSubmission();
          continue;
        }
        if (Date.now() - lastSessionCheck > 1_000) {
          lastSessionCheck = Date.now();
          try {
            await retryOnceOnExec137(() => tmux(['has-session', '-t', session]));
          } catch {
            yield* drainDeadRuntime();
            continue;
          }
          const pane = await retryOnceOnExec137(() =>
            tmux(['capture-pane', '-p', '-J', '-t', session]),
          );
          if (freebuffUpdateRequiredPane(pane))
            throw new FreebuffUpdateRequiredError(
              'Freebuff reported its runtime as retired',
              attemptVersion,
            );
          if (freebuffTakeoverPrompt(pane))
            throw Object.assign(new FreebuffSessionSlotBusyError(FREEBUFF_SESSION_SLOT_BUSY), {
              transient: true,
            });
          const accountLimit = freebuffAccountLimitError(pane);
          if (accountLimit) throw new FreebuffPtyError(accountLimit);
          paneQueued = freebuffSessionQueued(pane);
          if (!promptSubmitted && !paneQueued) {
            if (!sessionConfirmationSent && freebuffNeedsSessionConfirmation(pane)) {
              await tmux(['send-keys', '-t', session, 'Enter']);
              sessionConfirmationSent = true;
            } else if (!submissionResent && activeElapsedMs(submissionStartedAt) > 15_000) {
              const composer = await retryOnceOnExec137(() =>
                tmux(['capture-pane', '-p', '-J', '-t', session]),
              );
              if (freebuffPromptReady(composer, submissionPrompts[submissionIndex]!)) {
                await tmux(['send-keys', '-t', session, 'Enter']);
                submissionResent = true;
              }
            }
          }
          if (freebuffSessionEndedPane(pane)) {
            // Drain first: a turn that finished as the session closed is done.
            yield* processRows(await this.deps.readLogRows(runtime!, logsRoot, offsets));
            if (complete) continue;
            throw new FreebuffSessionExpiredError();
          }
        }
        const rows = await retryOnceOnExec137(() =>
          this.deps.readLogRows(runtime!, logsRoot, offsets),
        ).catch(() => null);
        if (!rows) {
          yield* drainDeadRuntime();
          continue;
        }
        checkAbort(signal);
        yield* processRows(rows);
        // The CLI writes text into its chat file while a step runs but only logs
        // the step when it ends, so poll that file on a throttle to stream the
        // answer as it is written instead of dumping it at step end.
        if (!complete && Date.now() - lastLiveReadAt >= FREEBUFF_LIVE_POLL_MS) {
          lastLiveReadAt = Date.now();
          // Only a root step's End row identifies its model. A previous step's
          // match cannot authorize this step. Keep tool receipts live either way.
          if (verifyEachStep && (await reasoning.observeGrowth())) {
            noteActivity();
            lastUpstreamError = null;
            lastUpstreamErrorAt = 0;
            if (
              !verifyingOutput ||
              activeElapsedMs(lastWaitingAt) >= self.deps.waitingHeartbeatMs
            ) {
              verifyingOutput = true;
              lastWaitingAt = Date.now();
              yield {
                type: 'waiting',
                waitingReason:
                  'Freebuff is generating. Waiting for confirmation of the selected model…',
              };
            }
          }
          const liveEvents = verifyEachStep ? [] : await reasoning.live();
          if (liveEvents.length > 0) {
            noteActivity();
            lastUpstreamError = null;
            lastUpstreamErrorAt = 0;
          }
          if (liveEvents.some((event) => event.type === 'content_delta' && event.content?.trim())) {
            currentSubmissionText = true;
            if (submissionIndex === lastSubmission) emittedContent = true;
          }
          if (submissionIndex === lastSubmission) yield* liveEvents;
        }
        if (!complete) {
          // A queued stretch is a live hold, not silence: keep it visible on
          // the heartbeat cadence and bound its total length like the slot
          // queue. An open tool call defers the idle check because its result
          // row is the activity that proves the turn is alive.
          const completionQueuedNow =
            paneQueued || (queuedRowsAt > 0 && activeElapsedMs(queuedRowsAt) < 15_000);
          yield* waitingRoomEvents(completionQueuedNow);
          const toolOpen = pendingToolCalls.size > 0;
          assertTurnNotIdle(completionQueuedNow, toolOpen);
          if (!completionQueuedNow) {
            const detail = toolOpen
              ? 'Freebuff is waiting for a tool to finish…'
              : verifyingOutput
                ? 'Freebuff is waiting for confirmation of the selected model…'
                : promptSubmitted || selectedModel
                  ? 'Freebuff is waiting for model output…'
                  : 'Freebuff is acknowledging your prompt…';
            const waiting = progressWaiting(detail, !toolOpen);
            if (waiting) yield waiting;
          }
          await waitForFreebuffPoll(250, signal);
        }
      }
      checkAbort(signal);
      if (!selectedModel)
        throw new FreebuffPtyError(
          'Freebuff did not verify the main agent model in its completion log',
        );
      if (!verifiedImageCount)
        throw new FreebuffPtyError(
          'Freebuff TUI did not report native image content for this turn',
        );
      // Never treat a stale run-state or a nested agent response as a successful empty root turn.
      if (!emittedContent)
        throw new FreebuffPtyError('Freebuff main prompt completed without a text response');
      usage.requestInputTokens = usageByModel.get(selectedModel) ?? [];
      usage.requestCount = usage.requestInputTokens.length;
      usage.finalContextTokens = usage.requestInputTokens.at(-1) ?? 0;
      usage.inputTokensProcessed = usage.requestInputTokens.reduce((sum, value) => sum + value, 0);
      if (usage.finalContextTokens > 0) {
        yield {
          type: 'usage_update',
          // This is the real final context occupancy reported in Freebuff's
          // own request log, so Kory's context meter can use it directly.
          tokensIn: usage.finalContextTokens,
          tokensOut: 0,
          // Billing needs all selected-model requests made during the agentic
          // turn, not only the final context. Output usage is not present in
          // Freebuff's log and therefore remains explicitly unknown.
          billingTokensIn: usage.inputTokensProcessed,
          billingTokensOut: 0,
          billingUsageSamples: usage.requestInputTokens.map((tokensIn) => ({
            tokensIn,
            tokensOut: 0,
          })),
          usagePrecision: 'input-context-only',
          accountId: account.id,
        };
      }
      yield { type: 'complete', finishReason: 'end_turn' };
    } catch (err: unknown) {
      // Restarting on a dropped connection can repeat an outstanding tool.
      // Its side effects are unknown until the matching result arrives.
      const toolUnconfirmed = pendingToolCalls.size > 0;
      if (
        toolUnconfirmed &&
        !signal.aborted &&
        (err instanceof FreebuffSessionExpiredError ||
          err instanceof FreebuffConnectionLostError ||
          err instanceof FreebuffUpdateRequiredError)
      ) {
        yield {
          type: 'error',
          errorTransient: false,
          error:
            'Freebuff lost the session before reporting a tool result. Check the tool’s effects before retrying the turn.',
        };
        return;
      }
      if (err instanceof FreebuffUpdateRequiredError) {
        // Report retirement to the wrapper; the per-attempt cleanup below
        // still runs before any retry launches.
        state.updateRequired = {
          kind: attemptKind,
          version: attemptKind === 'native' ? attemptVersion : err.version ?? attemptVersion,
        };
        return;
      }
      if (err instanceof FreebuffSessionExpiredError && !signal.aborted) {
        state.sessionExpired = true;
        return;
      }
      if (err instanceof FreebuffConnectionLostError && !signal.aborted) {
        state.connectionLost = err.message;
        return;
      }
      const aborted = signal.aborted || (err instanceof Error && err.name === 'AbortError');
      // Name the real cause when the host froze the process: without this the
      // user sees "the provider kept interrupting the request" for a Mac that
      // simply did not run the backend.
      const hostNote = aborted ? '' : stallCompensationNote(attemptStartedAt);
      const withHostNote = (text: string) => (hostNote ? `${text} ${hostNote}` : text);
      yield {
        type: 'error',
        error:
          timeout.signal.aborted && !request.signal?.aborted
            ? withHostNote('Freebuff PTY turn exceeded its runtime limit.')
            : aborted
              ? 'Freebuff PTY turn cancelled.'
              : err instanceof FreebuffPtyError || err instanceof FreebuffBridgePreparationError
                ? withHostNote(err.message)
                : withHostNote(
                    `Freebuff PTY failed during ${phase}. No private diagnostic output was retained.`,
                  ),
        errorTransient:
          !toolUnconfirmed &&
          !aborted &&
          ((err as { transient?: boolean }).transient === true || isTransientStreamErrorText(err)),
      };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      // Closing the consumer also cancels a parked acquire whose promise has
      // not transferred its release callback to this attempt.
      timeout.abort();
      // Give the TUI a moment to run its clean-exit path (defensive lease
      // release; shared with the abort path so it runs at most once) — then
      // the forced cleanup still runs unconditionally.
      await releaseSession(5_000);
      // Each cleanup is independent: one failure must not retain copied credentials or live grants.
      try {
        await stopRuntime();
      } catch {
        providerLog.warn({ provider: 'freebuff' }, 'Freebuff private runtime cleanup failed');
      }
      // The slot frees only after the runtime is down: its server-side
      // session can outlive the TUI, and a successor admitted while the old
      // container still lives would be superseded by the zombie.
      try {
        releaseSlot?.();
      } catch {
        providerLog.warn({ provider: 'freebuff' }, 'Freebuff session slot release failed');
      }
      if (slotAccountId) activeFreebuffTurns.delete(slotAccountId);
      try {
        await prepared?.cleanup();
      } catch {
        providerLog.warn({ provider: 'freebuff' }, 'Freebuff staged bridge cleanup failed');
      }
      try {
        lease?.cleanup();
      } catch {
        providerLog.warn({ provider: 'freebuff' }, 'Freebuff bridge grant cleanup failed');
      }
      if (runRoot) {
        try {
          discardTree(runRoot);
        } catch {
          providerLog.warn({ provider: 'freebuff' }, 'Freebuff private run cleanup failed');
        }
      }
    }
  }
}
