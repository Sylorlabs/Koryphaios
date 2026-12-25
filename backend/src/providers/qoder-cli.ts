// Qoder CLI provider — runs Alibaba's official `qodercli` harness.
//
// Headless mode (`qodercli -p`) authenticates with a Qoder Personal Access
// Token (`QODER_PERSONAL_ACCESS_TOKEN`) or a local `/login` session under
// `~/.qoder`, so Kory never needs a generic API key. `--output-format
// stream-json` is the only transport that exposes intermediate work, which is
// what lets this adapter record reasoning and tool activity instead of a final
// text blob.
//
// Verified against https://docs.qoder.com/cli/headless and
// https://docs.qoder.com/cli/authentication. The individual JSON record shapes
// are NOT vendor-documented, so `parseQoderStreamLine` maps only the shapes it
// can identify and silently skips the rest rather than guessing.

import { spawn } from 'node:child_process';
import type { ModelDef, ProviderConfig } from '@koryphaios/shared';
import { providerLog } from '../logger';
import { isUnix } from '../runtime/platform';
import { idleTurnTimeout } from '../runtime/user-wait';
import { detectQoderCliLogin } from './auth-utils';
import { appendBoundedProviderFrames } from './bounded-provider-stream';
import { whichBinary } from './cli-detection';
import { buildProviderCliEnv } from './cli-environment';
import { resolveCliAccountById } from './cli-accounts';
import {
  assertPrivateValuesAbsentFromArgv,
  spawnWithPrivateArtifactCleanup,
  writePrivatePromptToStdin,
} from './private-cli-transport';
import { safeProviderDiagnostic, safeProviderFailureMessage } from './provider-diagnostics';
import {
  recordedToolIdentity,
  recordedToolInput,
  recordedToolName,
  recordedToolOutput,
} from './recorded-tool';
import { terminateChildProcess } from './terminate-child';
import type { Provider, ProviderEvent, ProviderMessage, StreamRequest } from './types';

const QODER_BINARY = 'qodercli';
const QODER_STREAM_TIMEOUT_MS = 300_000;
function qoderIdleMs(): number {
  const raw = Number(process.env.KORY_TEST_QODER_IDLE_MS ?? '');
  return Number.isFinite(raw) && raw > 0 ? raw : QODER_STREAM_TIMEOUT_MS;
}

const MODELS_CACHE_TTL_MS = 5 * 60_000;
const MODELS_PROBE_TIMEOUT_MS = 20_000;
/** Discovery is opportunistic: the CLI ships no documented catalog command. */
const QODER_MODEL_COMMANDS: string[][] = [['--list-models'], ['models']];

const HARNESS_SYSTEM_NOTE =
  'You are running inside the Koryphaios orchestrator. Never spawn native subagents or use ' +
  "native delegation tools. To delegate or parallelize work, use Koryphaios's " +
  'kory__delegate_to_worker MCP tool when your role exposes it; otherwise return the need ' +
  'to the manager.';

/** One decoded `--output-format stream-json` line. Every field is optional. */
export interface QoderStreamRecord {
  type?: string;
  subtype?: string;
  text?: string;
  result?: string;
  is_error?: boolean;
  message?: { content?: QoderContentBlock[] };
  content?: QoderContentBlock[];
  name?: string;
  tool_name?: string;
  input?: unknown;
  output?: unknown;
  tool_input?: unknown;
  tool_output?: unknown;
  tool_call_id?: string;
  usage?: Record<string, unknown>;
}

interface QoderContentBlock {
  type?: string;
  id?: string;
  tool_call_id?: string;
  text?: string;
  thinking?: string;
  name?: string;
  input?: unknown;
  output?: unknown;
  content?: unknown;
  is_error?: boolean;
}

/** Pending tool_use/tool_call waiting for its matching tool_result so output is attached. */
export interface PendingQoderTool {
  toolCallId?: string;
  toolName: string;
  toolInput: string;
  startedAt?: number;
}

/** Flush any pending Qoder tool calls that never received a tool_result. */
export function flushPendingQoderTools(
  pendingTools: Map<string, PendingQoderTool>,
): ProviderEvent[] {
  if (pendingTools.size === 0) return [];
  const events: ProviderEvent[] = [];
  for (const pending of pendingTools.values()) {
    events.push({
      type: 'tool_executed',
      toolCallId: pending.toolCallId,
      toolName: pending.toolName,
      toolInput: pending.toolInput,
      toolOutput: '[Tool output unavailable — provider disconnected before the result was returned.]',
      isError: true,
    });
  }
  pendingTools.clear();
  return events;
}

/** Flatten provider messages into one prompt for a headless CLI turn. */
export function buildQoderPrompt(
  systemPrompt: string | undefined,
  messages: readonly ProviderMessage[],
): string {
  const lines: string[] = [];
  const sys = systemPrompt?.trim();
  lines.push(sys ? `${sys}\n\n${HARNESS_SYSTEM_NOTE}` : HARNESS_SYSTEM_NOTE, '');
  for (const message of messages) {
    const content =
      typeof message.content === 'string'
        ? message.content
        : message.content
            .map((block) =>
              block.type === 'text'
                ? block.text
                : block.type === 'image'
                  ? '[image attachment]'
                  : '',
            )
            .filter(Boolean)
            .join('\n');
    if (!content.trim()) continue;
    if (message.role === 'user') lines.push(`User: ${content}`);
    else if (message.role === 'assistant') lines.push(`Assistant: ${content}`);
    else if (message.role === 'tool') lines.push(`Tool result: ${content.slice(0, 8_000)}`);
    lines.push('');
  }
  return lines.join('\n').trim();
}

function numeric(usage: Record<string, unknown> | undefined, keys: readonly string[]): number {
  if (!usage) return 0;
  for (const key of keys) {
    const value = usage[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim()) {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return 0;
}

function optionalNumeric(
  usage: Record<string, unknown> | undefined,
  keys: readonly string[],
): number | undefined {
  if (!usage) return undefined;
  for (const key of keys) {
    const value = usage[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
}

function contentBlocks(record: QoderStreamRecord): QoderContentBlock[] {
  return record.message?.content ?? record.content ?? [];
}

/**
 * Map one decoded stream-json record to provider events.
 *
 * Unknown record shapes yield nothing. Reasoning is emitted only when the CLI
 * itself reports a thinking block, so a turn never displays fabricated
 * reasoning.
 */
export function parseQoderStreamLine(
  record: QoderStreamRecord,
  pendingTools: Map<string, PendingQoderTool> = new Map(),
): ProviderEvent[] {
  const events: ProviderEvent[] = [];
  const type = (record.type ?? '').toLowerCase();

  if (type === 'thinking' || type === 'reasoning' || type === 'thought') {
    const thinking = record.text ?? contentBlocks(record)[0]?.text;
    if (thinking) events.push({ type: 'thinking_delta', thinking });
    return events;
  }

  if (type === 'assistant' || type === 'message' || type === 'content') {
    for (const block of contentBlocks(record)) {
      const blockType = (block.type ?? '').toLowerCase();
      if (blockType === 'text' && block.text) {
        events.push({ type: 'content_delta', content: block.text });
        continue;
      }
      if (
        (blockType === 'thinking' || blockType === 'reasoning') &&
        (block.text ?? block.thinking)
      ) {
        events.push({ type: 'thinking_delta', thinking: block.text ?? block.thinking ?? '' });
        continue;
      }
      if (blockType === 'tool_use' || blockType === 'tool_call') {
        events.push({ type: 'thinking_stop' });
        const hasInlineOutput = block.output !== undefined || block.content !== undefined;
        if (hasInlineOutput) {
          events.push(toolEvent(block, undefined));
        } else {
          enqueuePendingQoderTool(block, block.tool_call_id ?? block.id, pendingTools);
        }
      }
    }
    return events;
  }

  if (type === 'tool_use' || type === 'tool_call' || type === 'tool_start') {
    events.push({ type: 'thinking_stop' });
    const hasInlineOutput = record.output !== undefined || record.tool_output !== undefined;
    if (hasInlineOutput) {
      events.push(toolEvent(record, undefined));
    } else {
      enqueuePendingQoderTool(record, record.tool_call_id, pendingTools);
    }
    return events;
  }

  if (type === 'tool_result' || type === 'tool_executed') {
    const rawName = recordedToolName({ name: record.name ?? record.tool_name });
    const key =
      (record.tool_call_id && pendingTools.has(record.tool_call_id)
        ? record.tool_call_id
        : undefined) ?? (rawName && pendingTools.has(rawName) ? rawName : undefined);
    const pending = key ? pendingTools.get(key) : undefined;
    if (key) pendingTools.delete(key);
    events.push(toolEvent(record, record, pending));
    return events;
  }

  if (type === 'result') {
    events.push(...flushPendingQoderTools(pendingTools));
    const usage = record.usage;
    if (usage) {
      const tokensIn = numeric(usage, ['input_tokens', 'inputTokens', 'prompt_tokens']);
      const tokensOut = numeric(usage, ['output_tokens', 'outputTokens', 'completion_tokens']);
      events.push({
        type: 'usage_update',
        tokensIn,
        tokensOut,
        tokensCacheRead: optionalNumeric(usage, ['cache_read_input_tokens', 'cacheReadTokens']),
        tokensCacheWrite: optionalNumeric(usage, [
          'cache_creation_input_tokens',
          'cacheWriteTokens',
        ]),
        estimated: true,
        billingTokensIn: tokensIn,
        billingTokensOut: tokensOut,
      });
    }
    if (record.is_error === true || record.subtype === 'error') {
      events.push({ type: 'error', error: record.result ?? 'Qoder CLI reported a failed turn.' });
      return events;
    }
    events.push({ type: 'complete', finishReason: 'end_turn' });
    return events;
  }

  return events;
}

function enqueuePendingQoderTool(
  record: QoderStreamRecord | QoderContentBlock,
  toolCallId: string | undefined,
  pendingTools: Map<string, PendingQoderTool>,
): void {
  const input = recordedToolInput(
    (record as QoderStreamRecord).input ??
      (record as QoderStreamRecord).tool_input ??
      (record as QoderContentBlock).input,
  );
  const rawName =
    (record as QoderStreamRecord).name ??
    (record as QoderStreamRecord).tool_name ??
    (record as QoderContentBlock).name;
  const tool = recordedToolIdentity(recordedToolName({ name: rawName }) ?? 'tool', input);
  const resolvedName = tool.name ?? 'tool';
  const key = toolCallId ?? resolvedName;
  pendingTools.set(key, {
    toolCallId,
    toolName: resolvedName,
    toolInput: JSON.stringify(tool.input),
    startedAt: Date.now(),
  });
}

function toolEvent(
  record: QoderStreamRecord | QoderContentBlock,
  resultRecord: QoderStreamRecord | undefined,
  pending?: PendingQoderTool,
): ProviderEvent {
  const input = recordedToolInput(
    (record as QoderStreamRecord).input ??
      (record as QoderStreamRecord).tool_input ??
      (record as QoderContentBlock).input,
  );
  const rawName =
    (record as QoderStreamRecord).name ??
    (record as QoderStreamRecord).tool_name ??
    (record as QoderContentBlock).name;
  const toolName = pending?.toolName ?? recordedToolName({ name: rawName }) ?? 'tool';
  const tool = recordedToolIdentity(toolName, input);
  const hasRecordInput =
    (record as QoderStreamRecord).input !== undefined ||
    (record as QoderStreamRecord).tool_input !== undefined ||
    (record as QoderContentBlock).input !== undefined;
  const toolInput =
    !hasRecordInput && pending?.toolInput ? pending.toolInput : JSON.stringify(tool.input);
  const output =
    (resultRecord as QoderStreamRecord | undefined)?.output ??
    (resultRecord as QoderStreamRecord | undefined)?.tool_output ??
    (record as QoderStreamRecord).output ??
    (record as QoderContentBlock).output ??
    (record as QoderContentBlock).content ??
    '';
  const rawDuration = (record as Record<string, unknown>).duration_ms;
  const durationMs =
    typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration >= 0
      ? Math.max(1, Math.round(rawDuration))
      : pending?.startedAt !== undefined
        ? Math.max(1, Date.now() - pending.startedAt)
        : undefined;
  return {
    type: 'tool_executed',
    toolCallId: (record as QoderStreamRecord).tool_call_id ?? pending?.toolCallId,
    toolName: tool.name,
    toolInput,
    toolOutput: (recordedToolOutput(output) || '[Tool output unavailable — provider returned no content.]').slice(0, 8_000),
    isError:
      (record as QoderStreamRecord).is_error === true ||
      (record as QoderContentBlock).is_error === true ||
      !recordedToolOutput(output),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

/** Build a ModelDef from a discovered CLI model id. Limits stay unknown. */
export function buildQoderModel(modelId: string, displayName?: string): ModelDef {
  const apiModelId = modelId.trim();
  return {
    id: `qoder-${apiModelId}`,
    name: (displayName ?? apiModelId).trim() || apiModelId,
    provider: 'qoder',
    apiModelId,
    contextWindow: 0,
    maxOutputTokens: 0,
    supportsStreaming: true,
    supportsAttachments: false,
  } as ModelDef;
}

/** Parse a model listing from either JSON or a human table. */
export function parseQoderModelList(output: string): ModelDef[] {
  const models: ModelDef[] = [];
  const seen = new Set<string>();
  const push = (id: string, name?: string) => {
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed.toLowerCase())) return;
    seen.add(trimmed.toLowerCase());
    models.push(buildQoderModel(trimmed, name));
  };

  const lines = output.replace(/\r\n/g, '\n').split('\n');
  for (const rawLine of lines) {
    const line = rawLine.replace(/\x1b\[[0-9;]*m/g, '').trim();
    if (!line || line.startsWith('#')) continue;
    if (/^\s*[[{]/u.test(line)) {
      try {
        const value: unknown = JSON.parse(line);
        collectJsonModels(value, push);
        continue;
      } catch {
        // Fall through to the text formats below.
      }
    }
    const match = line.match(/^[*\-•]?\s*([A-Za-z0-9._/+-]+)(?:\s+[-–—]\s+(.+))?$/u);
    if (match?.[1] && !/^(available|models?|default)$/i.test(match[1])) {
      push(match[1], match[2]);
    }
  }

  try {
    collectJsonModels(JSON.parse(output), push);
  } catch {
    // Plain-text output is the normal fallback.
  }
  return models;
}

function collectJsonModels(value: unknown, push: (id: string, name?: string) => void): void {
  if (typeof value === 'string') {
    push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectJsonModels(entry, push);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.models)) {
    collectJsonModels(record.models, push);
    return;
  }
  const id = record.id ?? record.name ?? record.model;
  if (typeof id === 'string') {
    push(id, typeof record.name === 'string' ? record.name : undefined);
  }
}

/**
 * Qoder CLI harness. One adapter instance per registry entry; models are
 * discovered opportunistically and cached, including a truthful empty result.
 */
export class QoderCliProvider implements Provider {
  readonly imageInputTransport = 'none' as const;
  readonly name = 'qoder' as const;
  private cachedModels: ModelDef[] | null = null;
  private modelsFetchedAt = 0;
  private modelsInFlight = false;
  private modelsRefreshStartedAt = 0;
  private discoveryError: string | undefined;

  constructor(readonly config: ProviderConfig) {}

  isAvailable(): boolean {
    return !this.config.disabled && !!whichBinary(QODER_BINARY) && detectQoderCliLogin();
  }

  listModels(): ModelDef[] {
    if (!this.cachedModels || Date.now() - this.modelsFetchedAt > MODELS_CACHE_TTL_MS) {
      this.refreshModels();
    }
    return this.cachedModels ?? [];
  }

  getModelDiscoveryError(): string | undefined {
    return this.discoveryError;
  }

  isModelDiscoveryInFlight(): boolean {
    return this.modelsInFlight;
  }

  refreshModels(forceRefresh = false): void {
    if (this.modelsInFlight) return;
    if (
      forceRefresh &&
      this.modelsRefreshStartedAt > 0 &&
      Date.now() - this.modelsRefreshStartedAt < 10_000
    ) {
      // Surface the skip instead of silently serving the cached catalog as
      // if discovery had just run. A probe already ran within the cooldown.
      this.discoveryError =
        'Model discovery was refreshed moments ago; retry the refresh in a few seconds.';
      return;
    }
    this.discoveryError = undefined;
    this.modelsRefreshStartedAt = Date.now();
    this.modelsInFlight = true;

    const runCandidate = (index: number): void => {
      if (index >= QODER_MODEL_COMMANDS.length) {
        this.cachedModels = [];
        this.modelsFetchedAt = Date.now();
        this.modelsInFlight = false;
        return;
      }
      const args = QODER_MODEL_COMMANDS[index];
      const child = spawn(QODER_BINARY, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildProviderCliEnv('qoder', {}),
      });
      let out = '';
      const append = (chunk: Buffer) => {
        if (out.length < 64 * 1024) out += chunk.toString();
      };
      child.stdout.on('data', append);
      child.stderr.on('data', append);

      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        const models = parseQoderModelList(out);
        if (models.length > 0) {
          this.cachedModels = models;
          this.modelsFetchedAt = Date.now();
          this.modelsInFlight = false;
          return;
        }
        runCandidate(index + 1);
      };
      child.once('error', finish);
      child.once('exit', finish);
      setTimeout(() => {
        void terminateChildProcess(child, { label: 'qoder' });
      }, MODELS_PROBE_TIMEOUT_MS).unref?.();
    };

    runCandidate(0);
  }

  private resolveCliModel(modelId: string | undefined): string | undefined {
    if (!modelId) return undefined;
    const match = this.listModels().find((m) => m.id === modelId || m.apiModelId === modelId);
    if (match?.apiModelId) return match.apiModelId;
    return modelId.replace(/^qoder-/, '');
  }

  async *streamResponse(request: StreamRequest): AsyncGenerator<ProviderEvent> {
    const bin = whichBinary(QODER_BINARY);
    if (!bin) {
      yield {
        type: 'error',
        error:
          'Qoder CLI (qodercli) not found on PATH. Install it (npm i -g @qoder-ai/qodercli), then reconnect.',
      };
      return;
    }
    if (!detectQoderCliLogin()) {
      yield {
        type: 'error',
        error:
          'Qoder CLI is not signed in — run "qodercli" and enter /login, or set QODER_PERSONAL_ACCESS_TOKEN.',
      };
      return;
    }

    const prompt = buildQoderPrompt(request.systemPrompt, request.messages);
    if (!prompt.trim()) {
      yield { type: 'error', error: 'Qoder: empty prompt' };
      return;
    }

    const args = ['-p', '--output-format', 'stream-json', '--permission-mode', 'accept_edits'];
    const cliModel = this.resolveCliModel(request.model);
    if (cliModel && cliModel !== 'auto') args.push('--model', cliModel);

    const cwd = request.workingDirectory?.trim() || process.cwd();
    const selectedAccount = resolveCliAccountById(
      'qoder',
      request.accountId ?? this.config.activeAccountId,
    );
    const env = buildProviderCliEnv(
      'qoder',
      selectedAccount
        ? { HOME: selectedAccount.profileDir, USERPROFILE: selectedAccount.profileDir }
        : {},
    );
    assertPrivateValuesAbsentFromArgv(args, [prompt, request.systemPrompt]);

    const child = spawnWithPrivateArtifactCleanup(
      () =>
        spawn(bin, args, {
          cwd,
          stdio: ['pipe', 'pipe', 'pipe'],
          env,
          detached: isUnix(),
        }),
      [],
    );
    writePrivatePromptToStdin(child, prompt);

    const onAbort = () => {
      void terminateChildProcess(child, { label: 'qoder' });
    };
    request.signal?.addEventListener('abort', onAbort, { once: true });

    const pendingTools = new Map<string, PendingQoderTool>();
    let timedOut = false;
    const timeout = idleTurnTimeout(
      request.sessionId,
      qoderIdleMs(),
      () => {
        providerLog.warn({ provider: 'qoder' }, 'Qoder harness timed out — killing CLI');
        timedOut = true;
        onAbort();
      },
      { deferWhile: () => pendingTools.size > 0 },
    );

    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-16_384);
    });

    const decoder = new TextDecoder();
    let buffer = '';
    let sawContent = false;
    let emittedComplete = false;

    try {
      for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
        if (request.signal?.aborted) break;
        const bounded = appendBoundedProviderFrames(
          buffer,
          decoder.decode(chunk, { stream: true }),
        );
        buffer = bounded.remainder;
        for (const raw of bounded.frames) {
          // A complete newline-terminated frame is progress. Partial bytes
          // stay in the remainder and never re-arm the idle clock, so a
          // child drip-feeding newline-less bytes cannot stall forever.
          timeout.reset();
          const line = raw.trim();
          if (!line) continue;
          let record: QoderStreamRecord;
          try {
            record = JSON.parse(line) as QoderStreamRecord;
          } catch (err: unknown) {
            providerLog.debug(
              safeProviderDiagnostic('qoder', 'stdout', err),
              'Qoder skipping non-JSON stream line',
            );
            continue;
          }
          for (const event of parseQoderStreamLine(record, pendingTools)) {
            if (event.type === 'content_delta' || event.type === 'thinking_delta')
              sawContent = true;
            if (event.type === 'complete') emittedComplete = true;
            yield event;
          }
        }
      }
    } catch (err: unknown) {
      const aborted =
        request.signal?.aborted || (err instanceof Error && err.name === 'AbortError');
      if (!aborted) {
        onAbort();
        const diagnostic = safeProviderDiagnostic('qoder', 'stream', err);
        providerLog.error(diagnostic, 'Qoder harness stream failed');
        yield { type: 'error', error: safeProviderFailureMessage('qoder', diagnostic) };
      }
      timeout.clear();
      request.signal?.removeEventListener('abort', onAbort);
      return;
    }

    // Bound the post-stream exit wait: a child can close stdout yet linger
    // without exiting, and an unbounded await would hang the turn after the
    // last event. The idle clock also fired onTimeout already calls onAbort;
    // race against termination so a SIGTERM-resistant child cannot re-park.
    const exitCode: number = await Promise.race([
      new Promise<number>((resolve) => {
        if (child.exitCode !== null) return resolve(child.exitCode);
        child.once('exit', (code) => resolve(code ?? 0));
      }),
      new Promise<number>((resolve) => {
        const t = setTimeout(() => resolve(-1), 10_000);
        t.unref?.();
      }),
    ]);
    if (exitCode === -1) void terminateChildProcess(child, { label: 'qoder' });
    timeout.clear();
    request.signal?.removeEventListener('abort', onAbort);
    if (timedOut && !request.signal?.aborted) {
      yield { type: 'error', error: 'qoder timed out with no output and was stopped.' };
      return;
    }
    if (request.signal?.aborted) return;

    for (const event of flushPendingQoderTools(pendingTools)) {
      yield event;
    }

    if (exitCode !== 0 && !sawContent) {
      const diagnostic = safeProviderDiagnostic('qoder', 'stderr', stderr, { exitCode });
      providerLog.warn(diagnostic, 'Qoder CLI exited unsuccessfully');
      yield {
        type: 'error',
        error: safeProviderFailureMessage('qoder', diagnostic, {
          authenticationAction:
            'Run "qodercli" then /login, or set QODER_PERSONAL_ACCESS_TOKEN, then reconnect.',
        }),
      };
      return;
    }
    if (!emittedComplete) yield { type: 'complete', finishReason: 'end_turn' };
  }
}
