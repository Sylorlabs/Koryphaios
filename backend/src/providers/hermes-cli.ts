// Hermes Agent provider — runs Nous Research's official `hermes` CLI harness.
//
// Single-query mode with `--format stream-json` emits one JSON object per stdout
// line (documented at
// https://hermes-agent.nousresearch.com/docs/reference/cli-commands):
//
//   system       subtype "init", model, session_id
//   text         text — a streamed assistant text delta
//   tool_use     name, input when available
//   tool_result  name, output (capped by the CLI), duration_ms, is_error
//   result       session_id, exit_code, text, tokens{input,output,total,cache_read,cache_write},
//                duration_ms, error
//
// The protocol carries NO reasoning event. This adapter therefore never emits
// `thinking_delta`: fabricating reasoning from the final answer would be a lie
// about what the harness produced.

import { managedTextTurn } from './managed-text-turn';
import { spawn } from 'node:child_process';
import type { ModelDef, ProviderConfig } from '@koryphaios/shared';
import { providerLog } from '../logger';
import { isUnix } from '../runtime/platform';
import { idleTurnTimeout } from '../runtime/user-wait';
import { detectHermesCliLogin } from './auth-utils';
import { appendBoundedProviderFrames } from './bounded-provider-stream';
import { whichBinary } from './cli-detection';
import { buildProviderCliEnv } from './cli-environment';
import { resolveCliAccountById } from './cli-accounts';
import { selectHermesAccount } from './hermes-account-selection';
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

const HERMES_BINARY = 'hermes';
const HERMES_STREAM_TIMEOUT_MS = 300_000;
function hermesIdleMs(): number {
  const raw = Number(process.env.KORY_TEST_HERMES_IDLE_MS ?? '');
  return Number.isFinite(raw) && raw > 0 ? raw : HERMES_STREAM_TIMEOUT_MS;
}

const MODELS_CACHE_TTL_MS = 5 * 60_000;
const MODELS_PROBE_TIMEOUT_MS = 20_000;
/**
 * Discovery is opportunistic: model selection normally lives in the profile.
 * `hermes model` is TTY-only and cannot be run non-interactively. No other
 * subcommand lists available models non-interactively in the current CLI.
 * Leave this empty so the probe loop terminates immediately; the fallback
 * below synthesises one `auto` entry so the UI always has something to show.
 */
const HERMES_MODEL_COMMANDS: string[][] = [];

const HARNESS_SYSTEM_NOTE =
  'You are running inside the Koryphaios orchestrator. Never spawn native subagents or use ' +
  'native delegation tools. Delegate only through the Koryphaios host when your role permits it.';

/** One decoded `--format stream-json` line. */
export interface HermesStreamRecord {
  type?: string;
  subtype?: string;
  timestamp?: number;
  text?: string;
  name?: string;
  input?: unknown;
  output?: unknown;
  duration_ms?: number;
  is_error?: boolean;
  tool_call_id?: string;
  model?: string;
  session_id?: string;
  exit_code?: number;
  error?: string;
  tokens?: {
    input?: number;
    output?: number;
    total?: number;
    cache_read?: number;
    cache_write?: number;
  };
}

/** Flatten provider messages into one prompt for a single-query CLI turn. */
export function buildHermesPrompt(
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

function tokenCount(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Pending tool_use waiting for its matching tool_result so output is attached. */
export interface PendingHermesTool {
  toolCallId?: string;
  toolName: string;
  toolInput: string;
  startedAt?: number;
}

/** Flush any pending Hermes tool calls that never received a tool_result. */
export function flushPendingHermesTools(
  pendingTools: Map<string, PendingHermesTool>,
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

/**
 * Map one decoded Hermes JSONL record to provider events.
 *
 * `system` carries only session metadata and produces no user-visible event.
 * Unknown shapes yield nothing.
 */
export function parseHermesStreamLine(
  record: HermesStreamRecord,
  pendingTools: Map<string, PendingHermesTool> = new Map(),
): ProviderEvent[] {
  switch ((record.type ?? '').toLowerCase()) {
    case 'text': {
      if (!record.text) return [];
      return [{ type: 'content_delta', content: record.text }];
    }
    case 'tool_use': {
      const tool = recordedToolIdentity(
        recordedToolName({ name: record.name }) ?? 'tool',
        recordedToolInput(record.input),
      );
      const resolvedName = tool.name ?? 'tool';
      const key = record.tool_call_id ?? resolvedName;
      pendingTools.set(key, {
        toolCallId: record.tool_call_id,
        toolName: resolvedName,
        toolInput: JSON.stringify(tool.input),
        startedAt: Date.now(),
      });
      return [{ type: 'thinking_stop' }];
    }
    case 'tool_result': {
      const rawName = recordedToolName({ name: record.name });
      const key =
        (record.tool_call_id && pendingTools.has(record.tool_call_id)
          ? record.tool_call_id
          : undefined) ?? (rawName && pendingTools.has(rawName) ? rawName : undefined);
      const pending = key ? pendingTools.get(key) : undefined;
      if (key) pendingTools.delete(key);
      const toolName = pending?.toolName ?? rawName ?? 'tool';
      const toolInput =
        pending?.toolInput ??
        JSON.stringify(recordedToolIdentity(toolName, recordedToolInput(record.input)).input);
      const durationMs =
        typeof record.duration_ms === 'number' &&
        Number.isFinite(record.duration_ms) &&
        record.duration_ms >= 0
          ? Math.max(1, Math.round(record.duration_ms))
          : pending?.startedAt !== undefined
            ? Math.max(1, Date.now() - pending.startedAt)
            : undefined;
      return [
        {
          type: 'tool_executed',
          toolCallId: record.tool_call_id ?? pending?.toolCallId,
          toolName,
          toolInput,
          toolOutput: record.output == null
            ? '[Tool output unavailable — provider returned no content.]'
            : recordedToolOutput(record.output),
          isError: record.is_error === true || record.output == null,
          ...(durationMs !== undefined ? { durationMs } : {}),
        },
      ];
    }
    case 'result': {
      const events: ProviderEvent[] = flushPendingHermesTools(pendingTools);
      const tokens = record.tokens;
      if (tokens) {
        const tokensIn = tokenCount(tokens.input);
        const tokensOut = tokenCount(tokens.output);
        events.push({
          type: 'usage_update',
          tokensIn,
          tokensOut,
          tokensCacheRead: tokens.cache_read,
          tokensCacheWrite: tokens.cache_write,
          estimated: true,
          billingTokensIn: tokensIn,
          billingTokensOut: tokensOut,
        });
      }
      if (record.error || (typeof record.exit_code === 'number' && record.exit_code !== 0)) {
        events.push({
          type: 'error',
          error: record.error ?? `Hermes CLI exited with code ${record.exit_code}.`,
        });
        return events;
      }
      events.push({ type: 'complete', finishReason: 'end_turn' });
      return events;
    }
    default:
      return [];
  }
}

/** Build a ModelDef from a discovered CLI model id. Limits stay unknown. */
export function buildHermesModel(modelId: string, displayName?: string): ModelDef {
  const apiModelId = modelId.trim();
  return {
    id: `hermes-${apiModelId}`,
    name: (displayName ?? apiModelId).trim() || apiModelId,
    provider: 'hermes',
    apiModelId,
    contextWindow: 0,
    maxOutputTokens: 0,
    supportsStreaming: true,
    supportsAttachments: false,
  } as ModelDef;
}

/** Parse a model listing from either JSON or a human table. */
export function parseHermesModelList(output: string): ModelDef[] {
  const models: ModelDef[] = [];
  const seen = new Set<string>();
  const push = (id: string, name?: string) => {
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed.toLowerCase())) return;
    seen.add(trimmed.toLowerCase());
    models.push(buildHermesModel(trimmed, name));
  };

  const jsonSource = output.trim();
  if (jsonSource.startsWith('[') || jsonSource.startsWith('{')) {
    try {
      collectJsonModels(JSON.parse(jsonSource), push);
      if (models.length > 0) return models;
    } catch {
      // Fall through to the text formats below.
    }
  }

  for (const rawLine of output.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.replace(/\x1b\[[0-9;]*m/g, '').trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^[*\-•]?\s*([A-Za-z0-9._/:+-]+)(?:\s+[-–—]\s+(.+))?$/u);
    if (match?.[1] && !/^(available|models?|default|setup|usage)$/i.test(match[1])) {
      push(match[1], match[2]);
    }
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
  const nested = record.models ?? record.data;
  if (Array.isArray(nested)) {
    collectJsonModels(nested, push);
    return;
  }
  const id = record.id ?? record.name ?? record.model;
  if (typeof id === 'string') {
    push(id, typeof record.name === 'string' ? record.name : undefined);
  }
}

/**
 * Hermes Agent harness. Reasoning is unavailable from the stream-json protocol,
 * so `thinking_delta` is never emitted for this provider.
 */
export class HermesCliProvider implements Provider {
  readonly imageInputTransport = 'none' as const;
  readonly name = 'hermes' as const;
  private cachedModels: ModelDef[] | null = null;
  private modelsFetchedAt = 0;
  private modelsInFlight = false;
  private modelsRefreshStartedAt = 0;
  private discoveryError: string | undefined;

  constructor(readonly config: ProviderConfig) {}

  isAvailable(): boolean {
    return !this.config.disabled && !!whichBinary(HERMES_BINARY) && detectHermesCliLogin();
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
      if (index >= HERMES_MODEL_COMMANDS.length) {
        // `hermes model` is TTY-only and cannot be probed non-interactively.
        // Fall back to a synthetic `auto` entry so the UI always has a
        // selectable model; `auto` is stripped from --model by resolveCliModel,
        // which lets the hermes profile pick the actual inference provider.
        this.cachedModels = [buildHermesModel('auto', 'Use Hermes profile default (model not discovered)')];
        this.modelsFetchedAt = Date.now();
        this.modelsInFlight = false;
        return;
      }
      const args = HERMES_MODEL_COMMANDS[index];
      const child = spawn(HERMES_BINARY, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: buildProviderCliEnv('hermes', {}),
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
        const models = parseHermesModelList(out);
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
        void terminateChildProcess(child, { label: 'hermes' });
      }, MODELS_PROBE_TIMEOUT_MS).unref?.();
    };

    runCandidate(0);
  }

  private resolveCliModel(modelId: string | undefined): string | undefined {
    if (!modelId) return undefined;
    const match = this.listModels().find((m) => m.id === modelId || m.apiModelId === modelId);
    if (match?.apiModelId) return match.apiModelId;
    return modelId.replace(/^hermes-/, '');
  }

  streamResponse(request: StreamRequest): AsyncGenerator<ProviderEvent> {
    return managedTextTurn(this.name, request, (turn) => this.streamClient(turn));
  }

  private async *streamClient(request: StreamRequest): AsyncGenerator<ProviderEvent> {
    const bin = whichBinary(HERMES_BINARY);
    if (!bin) {
      yield {
        type: 'error',
        error:
          'Hermes Agent CLI (hermes) not found on PATH. Install it, run "hermes setup --portal", then reconnect.',
      };
      return;
    }
    const account = selectHermesAccount(request.accountId ?? this.config.activeAccountId,
      (id) => resolveCliAccountById('hermes', id));
    if (account.kind === 'refused') {
      yield { type: 'error', error: 'Selected Hermes account is unavailable; select its exact profile again.' };
      return;
    }
    if (!detectHermesCliLogin()) {
      yield {
        type: 'error',
        error:
          'Hermes Agent has no local setup material — run "hermes setup --portal" or configure ~/.hermes/config.yaml.',
      };
      return;
    }

    const prompt = buildHermesPrompt(request.systemPrompt, request.messages);
    if (!prompt.trim()) {
      yield { type: 'error', error: 'Hermes: empty prompt' };
      return;
    }

    // `--query-file -` is the documented stdin path, so the prompt never lands
    // in argv where another process could read it.
    const args = ['chat', '--format', 'stream-json', '--query-file', '-'];
    const cliModel = this.resolveCliModel(request.model);
    if (cliModel && cliModel !== 'auto') args.push('--model', cliModel);

    const cwd = request.workingDirectory?.trim() || process.cwd();
    const selectedAccount = account.kind === 'exact' ? account.account : null;
    const env = buildProviderCliEnv(
      'hermes',
      selectedAccount
        ? {
            HOME: selectedAccount.profileDir,
            USERPROFILE: selectedAccount.profileDir,
            HERMES_HOME: selectedAccount.configDir,
          }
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
      void terminateChildProcess(child, { label: 'hermes' });
    };
    request.signal?.addEventListener('abort', onAbort, { once: true });

    const pendingTools = new Map<string, PendingHermesTool>();
    let timedOut = false;
    const timeout = idleTurnTimeout(
      request.sessionId,
      hermesIdleMs(),
      () => {
        providerLog.warn({ provider: 'hermes' }, 'Hermes harness timed out — killing CLI');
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
          let record: HermesStreamRecord;
          try {
            record = JSON.parse(line) as HermesStreamRecord;
          } catch (err: unknown) {
            providerLog.debug(
              safeProviderDiagnostic('hermes', 'stdout', err),
              'Hermes skipping non-JSON stream line',
            );
            continue;
          }
          for (const event of parseHermesStreamLine(record, pendingTools)) {
            if (event.type === 'content_delta') sawContent = true;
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
        const diagnostic = safeProviderDiagnostic('hermes', 'stream', err);
        providerLog.error(diagnostic, 'Hermes harness stream failed');
        yield { type: 'error', error: safeProviderFailureMessage('hermes', diagnostic) };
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
    if (exitCode === -1) void terminateChildProcess(child, { label: 'hermes' });
    timeout.clear();
    request.signal?.removeEventListener('abort', onAbort);
    if (timedOut && !request.signal?.aborted) {
      yield { type: 'error', error: 'hermes timed out with no output and was stopped.' };
      return;
    }
    if (request.signal?.aborted) return;

    for (const event of flushPendingHermesTools(pendingTools)) {
      yield event;
    }

    if (exitCode !== 0 && (!sawContent || request.tools?.length)) {
      const diagnostic = safeProviderDiagnostic('hermes', 'stderr', stderr, { exitCode });
      providerLog.warn(diagnostic, 'Hermes CLI exited unsuccessfully');
      yield {
        type: 'error',
        error: safeProviderFailureMessage('hermes', diagnostic, {
          authenticationAction:
            'Run "hermes setup --portal" (or configure ~/.hermes/config.yaml), then reconnect.',
        }),
      };
      return;
    }
    if (!emittedComplete && request.tools?.length) {
      yield { type: 'error', error: 'hermes ended before a final result.' };
      return;
    }
    if (!emittedComplete) yield { type: 'complete', finishReason: 'end_turn' };
  }
}
