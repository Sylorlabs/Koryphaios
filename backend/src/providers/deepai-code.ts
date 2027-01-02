// DeepAI Code provider — drives the installed DeepAI Code desktop app's
// bundled CLI shim (`~/.deepai-code/bin/deepai`) in headless print mode:
//
//   deepai chat -p "Follow the instructions on stdin." --output-format stream-json --model <slug>
//               [--mode ask|accept-edits|auto|plan|full-access]
//
// Verified against `deepai chat --help` on DeepAI Code v0.3.61: `-p` sends
// one message and prints the answer, piped stdin is appended after it, and
// `stream-json` emits one JSON line per event. Live capture (2026-12-24)
// shows the real vocabulary is:
//   {"type":"start","model":"deepai/deepai/nemotron-...","mode":"ask"}
//   {"type":"tool_start"|"tool_end",...}          (workspace prep etc.)
//   {"type":"message_delta","messageId":"...","text":"OK"}   ← text delta
//   {"type":"result","status":"completed"|"usage",
//    "exitCode":0|2,"result":"OK","error":"...",
//    "usage":{"inputTokens":26849,"outputTokens":2}}
// The parser handles that real schema first, and tolerates the Anthropic-
// shaped family plus flat shapes as a fallback.
//
// CRITICAL: the CLI reads piped stdin to EOF before emitting ANY output
// (verified live: stdin left open = zero lines for 18s+, output flows the
// instant stdin closes). The provider MUST end stdin right after spawn.
// A first-output timeout additionally guarantees a clear error instead of
// an infinite silent hang if the CLI/server never responds.
//
// Standalone (no GUI) by design: when no DeepAI server is running,
// `deepai chat -p` spawns its own ephemeral headless server
// (`serve --exit-on-stdin-close`) and stops it when the chat exits —
// verified live 2026-12-24 with the desktop app closed (free-model turn
// completed in ~4s). The GUI is NOT required. What does serialize access
// is the data directory's single-owner lease (`execution-owner.sqlite`):
// only one server/chat may hold it, so two concurrent `chat -p` turns
// collide with `ownership_busy` / "Another process owns this data
// directory" (and a chat whose server loses a hand-over to the desktop
// app polls up to 30s). This provider therefore serializes its own turns
// (single-flight queue below) and retries one transient ownership loss
// that produced no usable output. Abandoned generators terminate their
// CLI child in `finally` so a dying turn never leaves its ephemeral
// server holding the lease and wedging the next one.
//
// The model catalog is read from DeepAI's own non-secret cache
// (`~/.deepai-code/caches/deepai.json`); credentials are never read — only
// the existence of the encrypted account blob is checked.

import { managedTextTurn } from './managed-text-turn';
import { enabledCatalog } from './model-availability';
import { spawn, type ChildProcess } from 'node:child_process';
import type { ModelDef, ProviderConfig, ProviderName } from '@koryphaios/shared';
import { providerProcessGroupOptions } from '../runtime/platform';
import {
  projectMessagesForProvider,
  type Provider,
  type ProviderContentBlock,
  type ProviderEvent,
  type StreamRequest,
} from './types';
import { terminateChildProcess, type TerminableChildProcess } from './terminate-child';
import {
  DEEPAI_CODE_DOWNLOAD_URL,
  buildDeepAiCodeEnv,
  locateDeepAiCodeInstall,
  readDeepAiCodeCachedModels,
  type DeepAiCodeInstallation,
} from './deepai-code-runtime';

const CATALOG_TTL_MS = 5 * 60_000;
const FAILURE_BACKOFF_MS = 60_000;
/**
 * If the CLI emits nothing at all within this window, the turn is dead
 * (stdin never closed, desktop server unreachable, ...). Verified live
 * turns take ~8s to first output; 60s is generous. Env override:
 * KORY_DEEPAI_FIRST_OUTPUT_TIMEOUT_MS.
 */
const DEFAULT_FIRST_OUTPUT_TIMEOUT_MS = 60_000;

function firstOutputTimeoutMs(): number {
  const raw = process.env.KORY_DEEPAI_FIRST_OUTPUT_TIMEOUT_MS;
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_FIRST_OUTPUT_TIMEOUT_MS;
}

const MAX_DEEPAI_ATTEMPTS = 2;
const DEFAULT_OWNERSHIP_RETRY_DELAY_MS = 750;

/** True for the single-owner-lease failures (`ownership_busy`, `HostOwnershipBusyError`). */
export function isDeepAiOwnershipBusy(text: string | undefined): boolean {
  if (!text) return false;
  return /ownership_busy|HostOwnershipBusyError|Another process (?:already )?(?:owns|is using) this data directory|DeepAI worker unavailable/i.test(
    text,
  );
}

function delayUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', done);
      resolve();
    }, ms);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', done, { once: true });
  });
}

// Single-flight turn queue (see header): DeepAI's data directory admits
// one owner server at a time, so Koryphaios turns must not spawn
// concurrent `deepai chat -p` processes. FIFO, abort-aware while waiting.
let deepAiTurnChain: Promise<unknown> = Promise.resolve();
function acquireDeepAiTurnSlot(signal?: AbortSignal): Promise<(() => void) | null> {
  let release!: () => void;
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  const acquired = deepAiTurnChain.then(() => release);
  deepAiTurnChain = deepAiTurnChain.then(
    () => mine,
    () => mine,
  );
  if (!signal) return acquired;
  return Promise.race([
    acquired,
    new Promise<null>((resolve) => {
      if (signal.aborted) resolve(null);
      else signal.addEventListener('abort', () => resolve(null), { once: true });
    }),
  ]).then((r) => {
    // If aborted while queued, our place in the chain is already consumed;
    // release it immediately once the predecessor finishes so the chain
    // never stalls behind a dead waiter.
    if (r === null) void acquired.then((rel) => rel());
    return r;
  });
}

interface DeepAiAttemptOutcome {
  retryable: boolean;
}

export interface DeepAiTestHooks {
  locate?: () => DeepAiCodeInstallation | null;
  readModels?: (cachePath?: string) => ModelDef[];
  spawn?: (
    cliPath: string,
    args: string[],
    opts: { cwd: string; env: Record<string, string> },
  ) => DeepAiSpawnedProcess;
  /** Testing seam for child termination (defaults to terminateChildProcess). */
  terminate?: (child: TerminableChildProcess) => Promise<void>;
  /** First-stdout-output deadline (testing seam; default 60s, env-overridable). */
  firstOutputTimeoutMs?: number;
  /** Delay before the single ownership-busy retry (testing seam). */
  retryDelayMs?: number;
}

/** Minimal child-process shape the streaming parser consumes (real spawn or fake). */
export interface DeepAiSpawnedProcess {
  stdout: AsyncIterable<Uint8Array | string> | null;
  stderr?: AsyncIterable<Uint8Array | string> | null;
  stdin?: { write(data: string): unknown; end(): unknown } | null;
  exited: Promise<number>;
  child: TerminableChildProcess;
}

let testHooks: DeepAiTestHooks | null = null;

export function setDeepAiCodeTestHooksForTesting(hooks: DeepAiTestHooks | null): void {
  testHooks = hooks;
}

export function resetDeepAiCodeCachesForTesting(): void {
  testHooks = null;
}

function resolveInstallation(): DeepAiCodeInstallation | null {
  return testHooks?.locate ? testHooks.locate() : locateDeepAiCodeInstall();
}

function extractBlockText(blocks: ProviderContentBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === 'text' && block.text) parts.push(block.text);
    else if (block.type === 'tool_use') parts.push(`[Tool call: ${block.toolName ?? 'tool'}]`);
    else if (block.type === 'tool_result' && block.toolOutput)
      parts.push(`[Tool result: ${block.toolOutput}]`);
  }
  return parts.join('\n').trim();
}

/** Serialize a StreamRequest into one prompt string for `deepai chat -p`. */
export function formatDeepAiPrompt(request: StreamRequest): string {
  const sections: string[] = [];
  const system = request.systemPrompt?.trim();
  if (system) sections.push(`System:\n${system}`);
  // Cross-provider handoff: strip foreign reasoningContent and orphaned
  // block-form tool_result blocks before serializing (idempotent for
  // already-projected input).
  const projectedMessages = projectMessagesForProvider(request.messages, 'deepai-code');
  for (const msg of projectedMessages) {
    const text =
      typeof msg.content === 'string'
        ? msg.content.trim()
        : Array.isArray(msg.content)
          ? extractBlockText(msg.content)
          : '';
    if (!text) continue;
    if (msg.role === 'user') sections.push(`User:\n${text}`);
    else if (msg.role === 'assistant') sections.push(`Assistant:\n${text}`);
    else if (msg.role === 'system') sections.push(`System:\n${text}`);
    else if (msg.role === 'tool') sections.push(`Tool (${msg.tool_call_id ?? 'result'}):\n${text}`);
  }
  if (sections.length === 0) return '';
  if (
    sections.length === 1 &&
    !system &&
    projectedMessages.length === 1 &&
    projectedMessages[0]?.role === 'user'
  ) {
    const only = projectedMessages[0].content;
    return typeof only === 'string' ? only.trim() : extractBlockText(only);
  }
  return sections.join('\n\n');
}

function resolveMode(config: ProviderConfig, request: StreamRequest): string {
  const candidate = (config as ProviderConfig & { mode?: unknown }).mode;
  if (
    candidate === 'ask' ||
    candidate === 'accept-edits' ||
    candidate === 'auto' ||
    candidate === 'plan' ||
    candidate === 'full-access'
  ) {
    return candidate;
  }
  if (request.interactionMode === 'plan') return 'plan';
  if (request.permissionMode === 'yolo') return 'full-access';
  if (request.permissionMode === 'edits') return 'accept-edits';
  return 'ask';
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Map one parsed stream-json line (tolerant of Anthropic-shaped and flat
 * event shapes) onto Koryphaios provider events. Returns null for lines the
 * parser cannot classify (heartbeats, system/init notices, tool bookkeeping).
 */
export function deepAiEventFromLine(
  line: string,
  state: { thinkingOpen: boolean; expectedModel?: string },
): ProviderEvent[] {
  const trimmed = line.trim();
  if (!trimmed) return [];
  let obj: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    obj = parsed as Record<string, unknown>;
  } catch {
    return [];
  }

  const type = typeof obj.type === 'string' ? obj.type : '';
  const delta = (obj.delta && typeof obj.delta === 'object' ? obj.delta : {}) as Record<
    string,
    unknown
  >;
  const message = (obj.message && typeof obj.message === 'object' ? obj.message : {}) as Record<
    string,
    unknown
  >;
  const usage = (
    obj.usage && typeof obj.usage === 'object'
      ? obj.usage
      : message.usage && typeof message.usage === 'object'
        ? message.usage
        : {}
  ) as Record<string, unknown>;

  const events: ProviderEvent[] = [];
  const recordUsage = () => {
    // Real CLI: usage.{inputTokens,outputTokens} on the result line.
    const tokensIn =
      num(usage.inputTokens) ??
      num(usage.input_tokens) ??
      num(obj.tokensIn) ??
      num(obj.inputTokens);
    const tokensOut =
      num(usage.outputTokens) ??
      num(usage.output_tokens) ??
      num(obj.tokensOut) ??
      num(obj.outputTokens);
    const cacheRead = num(usage.cache_read_input_tokens) ?? num(obj.tokensCacheRead);
    const cacheWrite = num(usage.cache_creation_input_tokens) ?? num(obj.tokensCacheWrite);
    if (tokensIn === undefined && tokensOut === undefined) return;
    events.push({
      type: 'usage_update',
      ...(tokensIn !== undefined ? { tokensIn } : {}),
      ...(tokensOut !== undefined ? { tokensOut } : {}),
      ...(cacheRead !== undefined ? { tokensCacheRead: cacheRead } : {}),
      ...(cacheWrite !== undefined ? { tokensCacheWrite: cacheWrite } : {}),
      usagePrecision: 'provider-reported',
    });
  };
  const closeThinking = () => {
    if (state.thinkingOpen) {
      state.thinkingOpen = false;
      events.push({ type: 'thinking_stop' });
    }
  };

  // The CLI's start frame adds one provider namespace to the full catalog
  // slug. Never compare only the last segment: a different upstream can
  // publish the same model name.
  const expected = state.expectedModel;
  if (
    expected &&
    !obj.parent_tool_use_id &&
    [obj.model, message.model].some(
      (id) => id != null && id !== expected && id !== `deepai/${expected}`,
    )
  ) {
    closeThinking();
    events.push({
      type: 'error',
      error: 'DeepAI Code selected a different model. Refresh models and retry.',
      errorTransient: false,
    });
    return events;
  }

  // Flat Koryphaios-shaped lines.
  if (type === 'thinking_delta') {
    const thinking = str(obj.thinking) ?? str(delta.thinking) ?? str(obj.text);
    if (thinking) {
      state.thinkingOpen = true;
      events.push({ type: 'thinking_delta', thinking });
    }
    return events;
  }
  if (type === 'content_delta' || type === 'text_delta') {
    const content = str(obj.content) ?? str(delta.text) ?? str(obj.text);
    if (content) {
      closeThinking();
      events.push({ type: 'content_delta', content });
    }
    return events;
  }
  if (type === 'usage_update') {
    recordUsage();
    return events;
  }
  if (type === 'error') {
    closeThinking();
    const messageText = str(obj.error) ?? str(obj.message) ?? 'DeepAI Code reported an error.';
    events.push({ type: 'error', error: messageText });
    return events;
  }

  // Anthropic-shaped stream events emitted by the bundled agent server.
  if (type === 'content_block_delta') {
    const deltaType = typeof delta.type === 'string' ? delta.type : '';
    if (deltaType === 'thinking_delta') {
      const thinking = str(delta.thinking);
      if (thinking) {
        state.thinkingOpen = true;
        events.push({ type: 'thinking_delta', thinking });
      }
    } else if (deltaType === 'text_delta') {
      const content = str(delta.text);
      if (content) {
        closeThinking();
        events.push({ type: 'content_delta', content });
      }
    }
    return events;
  }
  // Real live schema: message_delta carries the incremental text at
  // top-level `text` (Anthropic's message_delta carries only usage).
  if (type === 'message_delta') {
    const content = str(obj.text) ?? str(obj.content);
    if (content) {
      closeThinking();
      events.push({ type: 'content_delta', content });
    }
    recordUsage();
    return events;
  }
  if (type === 'content_block_stop' || type === 'message_stop') {
    recordUsage();
    return events;
  }
  // Tool bookkeeping (workspace preparation etc.) — not yielded, but a
  // tool_end proves the turn is alive; the streaming loop counts raw
  // stdout lines separately for the first-output timeout.
  if (type === 'start' || type === 'tool_start' || type === 'tool_end') {
    return events;
  }
  if (type === 'result' || type === 'complete' || type === 'message_complete') {
    closeThinking();
    recordUsage();
    // Real CLI: status "completed" | "usage" (exitCode 2, error text) etc.
    const status = str(obj.status);
    const isError =
      obj.is_error === true ||
      (typeof obj.exitCode === 'number' && obj.exitCode !== 0) ||
      obj.subtype === 'error' ||
      status === 'error' ||
      status === 'failed' ||
      status === 'usage' ||
      (status !== undefined &&
        status !== 'completed' &&
        status !== 'complete' &&
        status !== 'success');
    if (isError) {
      events.push({ type: 'error', error: str(obj.error) ?? 'DeepAI Code turn failed.' });
    } else {
      events.push({ type: 'complete', finishReason: 'end_turn' });
    }
    return events;
  }

  return events;
}

function spawnDeepAi(
  cliPath: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string> },
): DeepAiSpawnedProcess {
  const child: ChildProcess = spawn(cliPath, args, {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    ...providerProcessGroupOptions(),
  });
  // An early CLI exit can close the pipe while a large tool manifest drains.
  // The child exit and result below decide whether the turn succeeded.
  child.stdin?.on('error', () => {});
  const exited = new Promise<number>((resolve) => {
    child.once('error', () => resolve(-1));
    child.once('close', (code) => resolve(typeof code === 'number' ? code : -1));
  });
  return { stdout: child.stdout, stderr: child.stderr, stdin: child.stdin, exited, child };
}

export class DeepAiCodeProvider implements Provider {
  readonly name: ProviderName = 'deepai-code';
  config: ProviderConfig;
  private catalog?: { path: string; models: ModelDef[]; expiresAt: number };

  constructor(config: ProviderConfig) {
    this.config = config;
  }

  isAvailable(): boolean {
    const install = resolveInstallation();
    return (
      !this.config.disabled &&
      this.config.activeAccountId === undefined &&
      !!install?.cliPath &&
      install.hasAccountFile
    );
  }

  listModels(): ModelDef[] {
    const install = resolveInstallation();
    if (
      this.config.disabled ||
      this.config.activeAccountId !== undefined ||
      !install?.cliPath ||
      !install.hasAccountFile
    ) {
      this.catalog = undefined;
      return [];
    }
    if (this.catalog?.path === install.cachePath && this.catalog.expiresAt > Date.now())
      return this.catalog.models;
    return this.readCatalog(install.cachePath);
  }

  private readCatalog(path: string): ModelDef[] {
    const models = (testHooks?.readModels ?? readDeepAiCodeCachedModels)(path);
    // Negative-cache the empty result itself. A failed refresh revokes the
    // previous list, even when the refresh came from a background tick.
    this.catalog = {
      path,
      models,
      expiresAt: Date.now() + (models.length ? CATALOG_TTL_MS : FAILURE_BACKOFF_MS),
    };
    return models;
  }

  refreshModels(_forceRefresh?: boolean): void {
    this.catalog = undefined;
    this.listModels();
  }

  isModelCatalogAuthoritative(): boolean {
    return true;
  }

  streamResponse(request: StreamRequest): AsyncGenerator<ProviderEvent> {
    return managedTextTurn(this.name, request, (turn) => this.streamClient(turn));
  }

  private async *streamClient(request: StreamRequest): AsyncGenerator<ProviderEvent> {
    // This shim uses one CLI-owned account. It cannot select a named profile.
    if (
      this.config.disabled ||
      request.accountId !== undefined ||
      this.config.activeAccountId !== undefined
    ) {
      yield {
        type: 'error',
        error: 'The selected DeepAI Code account is unavailable.',
        errorTransient: false,
      };
      return;
    }
    const install = resolveInstallation();
    if (!install || !install.cliPath) {
      yield {
        type: 'error',
        error: `DeepAI Code is not installed. Download the DeepAI Code app at ${DEEPAI_CODE_DOWNLOAD_URL}, sign in, and retry.`,
      };
      return;
    }
    if (!install.hasAccountFile) {
      yield {
        type: 'error',
        error:
          'DeepAI Code is installed, but no signed-in DeepAI account was found yet. Sign in once (in the DeepAI Code app or with `deepai connect`), then retry — the app does not need to stay open.',
      };
      return;
    }

    const promptText = formatDeepAiPrompt(request);
    if (!promptText) {
      yield { type: 'error', error: 'Cannot send an empty prompt to DeepAI Code.' };
      return;
    }
    if (request.signal?.aborted) return;

    // Catalog slugs already carry the `deepai/` prefix the CLI wants
    // (`deepai/nemotron-...`); stripping it yields "No model X is ready"
    // (verified live, exit 2). Strip only the Koryphaios provider prefix.
    const model = request.model.trim().replace(/^deepai-code\//, '');
    const args = [
      'chat',
      '-p',
      'Follow the instructions on stdin.',
      '--output-format',
      'stream-json',
    ];
    args.push('--model', model);
    args.push('--mode', request.tools?.length ? 'plan' : resolveMode(this.config, request));

    const cwd = request.workingDirectory?.trim() || process.cwd();
    const env = buildDeepAiCodeEnv(process.env, install.dataHome);
    const spawnFn = testHooks?.spawn ?? spawnDeepAi;
    const terminate =
      testHooks?.terminate ??
      ((child: TerminableChildProcess) => terminateChildProcess(child, { label: 'deepai-code' }));

    // Single-flight: every `deepai chat -p` either attaches to the one
    // running DeepAI server or spawns its own ephemeral one, and both paths
    // take the data directory's single-owner lease. Two concurrent chats
    // collide (`ownership_busy` / "Another process owns this data
    // directory", up to a 30s hand-over poll in the CLI). Koryphaios may
    // legitimately start parallel turns (user turn + title generation), so
    // serialize at the provider boundary regardless of the GUI's state.
    const release = await acquireDeepAiTurnSlot(request.signal);
    if (!release) return;
    try {
      const maxAttempts = MAX_DEEPAI_ATTEMPTS;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (request.signal?.aborted) return;
        // Recheck after waiting for the lease, including on ownership retries.
        // Neither a changed data home nor a retired slug may select a default.
        const current = resolveInstallation();
        if (
          this.config.disabled ||
          this.config.activeAccountId !== undefined ||
          !current?.hasAccountFile ||
          current.cliPath !== install.cliPath ||
          current.dataHome !== install.dataHome ||
          current.accountPath !== install.accountPath ||
          current.cachePath !== install.cachePath
        ) {
          this.catalog = undefined;
          yield {
            type: 'error',
            error: 'The DeepAI Code login changed. Reconnect and retry.',
            errorTransient: false,
          };
          return;
        }
        const models = enabledCatalog(
          this.readCatalog(current.cachePath),
          this.config.selectedModels ?? [],
        );
        if (!model || !models.some((entry) => entry.id === model)) {
          yield {
            type: 'error',
            error: 'The selected DeepAI Code model is unavailable. Refresh models and retry.',
            errorTransient: false,
          };
          return;
        }
        const outcome = yield* this.runDeepAiAttempt(
          install.cliPath,
          args,
          model,
          cwd,
          env,
          promptText,
          request,
          spawnFn,
          terminate,
        );
        if (!outcome.retryable || attempt === maxAttempts - 1) return;
        // Transient ownership loss (a sibling chat's ephemeral server had
        // not released the lease yet): nothing was yielded to the caller,
        // so one bounded retry is safe — no double-spend, no double answer.
        const delayMs = testHooks?.retryDelayMs ?? DEFAULT_OWNERSHIP_RETRY_DELAY_MS;
        await delayUnlessAborted(delayMs, request.signal);
      }
    } finally {
      release();
    }
  }

  private async *runDeepAiAttempt(
    cliPath: string,
    args: string[],
    expectedModel: string,
    cwd: string,
    env: Record<string, string>,
    promptText: string,
    request: StreamRequest,
    spawnFn: NonNullable<DeepAiTestHooks['spawn']>,
    terminate: (child: TerminableChildProcess) => Promise<void>,
  ): AsyncGenerator<ProviderEvent, DeepAiAttemptOutcome> {
    let proc: DeepAiSpawnedProcess;
    try {
      proc = spawnFn(cliPath, args, { cwd, env });
    } catch (err) {
      yield {
        type: 'error',
        error: `Failed to launch the DeepAI Code CLI: ${err instanceof Error ? err.message : String(err)}`,
      };
      return { retryable: false };
    }

    // CRITICAL (verified live): `deepai chat -p` reads piped stdin to EOF
    // before emitting ANY output. Leaving stdin open hangs forever with
    // zero lines. Pipe the full prompt privately, then close immediately.
    try {
      proc.stdin?.write(promptText);
      proc.stdin?.end();
    } catch {
      await terminate(proc.child);
      yield { type: 'error', error: 'DeepAI Code could not accept the prompt.' };
      return { retryable: false };
    }

    let aborted = false;
    let timedOut = false;
    let childExited = false;
    let terminateRequested = false;
    const requestTerminate = () => {
      if (terminateRequested) return;
      terminateRequested = true;
      void terminate(proc.child);
    };
    proc.exited.then(
      () => {
        childExited = true;
      },
      () => {
        childExited = true;
      },
    );
    const onAbort = () => {
      aborted = true;
      requestTerminate();
    };
    request.signal?.addEventListener('abort', onAbort, { once: true });

    const stderrChunks: string[] = [];
    let stderrFull = false;
    const drainStderr = (async () => {
      try {
        if (!proc.stderr) return;
        for await (const chunk of proc.stderr) {
          if (stderrFull) continue;
          const text = typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk);
          stderrChunks.push(text);
          const joined = stderrChunks.join('');
          if (joined.length > 4000) {
            stderrChunks.length = 0;
            stderrChunks.push(joined.slice(-4000));
            stderrFull = true;
          }
        }
      } catch {
        /* stderr is diagnostics only */
      }
    })();

    const state = { thinkingOpen: false, expectedModel };
    let sawTerminal = false;
    let sawErrorEvent = false;
    let sawUsableOutput = false;

    const timeoutMs = testHooks?.firstOutputTimeoutMs ?? firstOutputTimeoutMs();
    let progressTimer: ReturnType<typeof setTimeout> | undefined;
    let rejectProgress: ((err: Error) => void) | null = null;
    // A fresh watchdog per wait: it fires only if NO stdout bytes arrive
    // within timeoutMs. `start`/`tool_*` lines alone don't satisfy it
    // forever — the deadline measures *visible* progress: any chunk after
    // the first resets it, and yielding any event also (re)arms it below.
    // (A wedged server emits start/tool_end then goes silent; this still
    // times out instead of hanging.)
    const armProgressWatchdog = () => {
      if (progressTimer) clearTimeout(progressTimer);
      return new Promise<never>((_resolve, reject) => {
        rejectProgress = reject;
        progressTimer = setTimeout(() => {
          timedOut = true;
          requestTerminate();
          reject(
            new Error(
              `timed out after ${Math.round(timeoutMs / 1000)}s waiting for DeepAI Code output`,
            ),
          );
        }, timeoutMs);
      });
    };
    let progressWatchdog = armProgressWatchdog();
    progressWatchdog.catch(() => undefined);

    try {
      if (proc.stdout) {
        const decoder = new TextDecoder();
        let buffer = '';
        const stdoutIter = (proc.stdout as AsyncIterable<Uint8Array | string>)[
          Symbol.asyncIterator
        ]();
        for (;;) {
          if (aborted || request.signal?.aborted) break;
          const nextP = stdoutIter.next();
          let chunk: IteratorResult<Uint8Array | string>;
          try {
            chunk = (await Promise.race([nextP, progressWatchdog])) as IteratorResult<
              Uint8Array | string
            >;
          } catch (err) {
            if (timedOut) {
              if (state.thinkingOpen) {
                state.thinkingOpen = false;
                yield { type: 'thinking_stop' };
              }
              yield {
                type: 'error',
                error: `DeepAI Code stalled with no output for ${Math.round(timeoutMs / 1000)}s — no DeepAI Code server (desktop app or standalone) responded. The local server may be wedged; retrying usually recovers once its lock clears. (${err instanceof Error ? err.message : String(err)})`,
                errorTransient: true,
              };
              return { retryable: false };
            }
            throw err;
          }
          if (chunk.done) break;
          const chunkValue = chunk.value;
          if (aborted || request.signal?.aborted) break;
          buffer +=
            typeof chunkValue === 'string'
              ? chunkValue
              : decoder.decode(chunkValue, { stream: true });
          let newline = buffer.indexOf('\n');
          while (newline >= 0) {
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            for (const event of deepAiEventFromLine(line, state)) {
              if (event.type === 'error' && event.errorTransient === false) {
                requestTerminate();
                yield event;
                return { retryable: false };
              }
              if (event.type === 'complete') sawTerminal = true;
              if (event.type === 'error') {
                sawTerminal = true;
                sawErrorEvent = true;
              }
              if (event.type === 'content_delta' || event.type === 'thinking_delta')
                sawUsableOutput = true;
              yield event;
            }
            if (aborted || request.signal?.aborted) break;
            // A complete line is progress: re-arm so a slow-but-alive turn
            // (workspace prep, queued model) does not false-positive, while
            // a silent wedge still times out. Bytes without a newline do
            // NOT re-arm: a server drip-feeding a partial line just under
            // the deadline would otherwise reset the watchdog forever and
            // hang the turn silently. Those partial bytes are still
            // buffered and delivered when the newline finally arrives.
            if (!timedOut) {
              progressWatchdog = armProgressWatchdog();
              progressWatchdog.catch(() => undefined);
            }
            newline = buffer.indexOf('\n');
          }
        }
        buffer += decoder.decode();
        if (buffer.trim() && !aborted && !request.signal?.aborted) {
          for (const event of deepAiEventFromLine(buffer, state)) {
            if (event.type === 'error' && event.errorTransient === false) {
              requestTerminate();
              yield event;
              return { retryable: false };
            }
            if (event.type === 'complete') sawTerminal = true;
            if (event.type === 'error') {
              sawTerminal = true;
              sawErrorEvent = true;
            }
            if (event.type === 'content_delta' || event.type === 'thinking_delta')
              sawUsableOutput = true;
            yield event;
          }
        }
      }

      // Bound the post-stream wait. A CLI can close stdout yet linger (its
      // ephemeral server shutting down, a hung child it spawned) without
      // ever exiting; awaiting `exited` unbounded would hang the turn after
      // the last event. On expiry, terminate and fall through to the
      // exit-code handling below with the synthetic failure code.
      const exitWait = Promise.race([
        proc.exited.catch(() => -1),
        new Promise<number>((resolveWait) => {
          if (request.signal?.aborted) resolveWait(-1);
          else {
            const timer = setTimeout(() => {
              requestTerminate();
              resolveWait(-1);
            }, timeoutMs);
            timer.unref?.();
            request.signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                resolveWait(-1);
              },
              { once: true },
            );
          }
        }),
      ]);
      const exitCode = await exitWait;
      childExited = true;
      await drainStderr.catch(() => undefined);

      if (aborted || request.signal?.aborted) return { retryable: false };

      if (sawTerminal && (sawErrorEvent || exitCode === 0 || !request.tools?.length))
        return { retryable: false };

      if (exitCode !== 0) {
        const detail = stderrChunks.join('').trim().slice(0, 1000);
        // Transient single-owner loss before any usable output (concurrent
        // chat, dying ephemeral server, desktop hand-over): retryable.
        // The caller retries once, so suppress the error event this attempt.
        if (!sawUsableOutput && isDeepAiOwnershipBusy(detail)) {
          return { retryable: true };
        }
        if (state.thinkingOpen) {
          state.thinkingOpen = false;
          yield { type: 'thinking_stop' };
        }
        yield {
          type: 'error',
          ...(detail
            ? { error: `DeepAI Code exited with code ${exitCode}: ${detail}` }
            : { error: `DeepAI Code exited with code ${exitCode}.` }),
          errorTransient: exitCode !== 2,
        };
        return { retryable: false };
      }

      // Clean exit with no terminal event: the CLI printed its answer (or
      // nothing) and left. Close any open thinking and complete cleanly.
      if (request.tools?.length) {
        yield { type: 'error', error: 'DeepAI Code ended before a final result.' };
        return { retryable: false };
      }
      if (state.thinkingOpen) {
        state.thinkingOpen = false;
        yield { type: 'thinking_stop' };
      }
      yield { type: 'complete', finishReason: 'end_turn' };
      return { retryable: false };
    } catch (err) {
      if (aborted || request.signal?.aborted) return { retryable: false };
      requestTerminate();
      yield {
        type: 'error',
        error: `DeepAI Code turn failed: ${err instanceof Error ? err.message : String(err)}`,
        errorTransient: true,
      };
      return { retryable: false };
    } finally {
      if (progressTimer) clearTimeout(progressTimer);
      void rejectProgress;
      request.signal?.removeEventListener('abort', onAbort);
      // Consumer abandoned the generator (or an early return) while the CLI
      // is still alive: terminate it so its ephemeral server releases the
      // data-directory lease instead of wedging the next turn. Idempotent —
      // abort/timeout paths already requested termination exactly once.
      if (!childExited) requestTerminate();
    }
  }
}
