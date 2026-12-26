// Freecode Desktop provider — drives the installed Freecode desktop app's
// standalone headless runtime (`app/local/runtime.mjs`, zero Electron imports)
// and falls back to the standalone CLI's bundled `opencode.exe` engine when
// only the CLI is installed.
//
// Design highlights:
//   - No desktop UI window needed.
//   - Isolation: Koryphaios never starts a competing engine. `runtime.mjs`
//     persists its engine port in Desktop's shared `service.json` and restarts
//     the daemon when it changes, so binding a Kory-only port (the old 49588)
//     rewrites Desktop's config and bounces a running app. Instead Kory
//     attaches read/write HTTP to Desktop's own warm engine when it is
//     reachable (skipping `initialize()`/`prepareEngine()` entirely), and
//     otherwise initializes the shared engine on Desktop's own configured
//     port — never a different one. `process.env` is restored after the
//     one-time module load (see `withFreecodeRuntimeEnv`).
//   - Never copies or stores Freecode's `session.json` tokens inside Koryphaios.
//   - Negative-caches failed catalog/usage probes so `getStatus()` never spawns
//     repeatedly.
//   - Honestly exposes flat context/output limits (200k / 32k) and capabilities
//     without fabricating fake reasoning-effort selectors that Freecode's
//     funded API does not currently support.
//   - Exposes live `/usage` quota data (daily % burned, reset time, total
//     messages/tokens, active days) matching Koryphaios's billing/usage views.

import { pathToFileURL } from 'node:url';
import type { ModelDef, ProviderConfig, ProviderName } from '@koryphaios/shared';
import { providerLog } from '../logger';
import type { Provider, ProviderContentBlock, ProviderEvent, StreamRequest } from './types';
import { projectMessagesForProvider } from './types';
import {
  FREECODE_BASELINE_DESKTOP_MODELS,
  FREECODE_DESKTOP_DEFAULT_PORT,
  buildFreecodeRuntimeEnv,
  callFreecodeEngineDirect,
  locateFreecodeInstallation,
  modelsFromFreecodeCatalog,
  parseFreecodeAccountUsage,
  probeFreecodeEngine,
  readFreecodeServiceConfig,
  withFreecodeRuntimeEnv,
  type FreecodeAccountUsageRaw,
  type FreecodeApprovalMode,
  type FreecodeFundedModelEntry,
  type FreecodeInstallation,
  type FreecodeUsageSummary,
} from './freecode-desktop-runtime';

export interface FreecodeRuntimeModule {
  initialize?: () => Promise<boolean>;
  prepareEngine?: () => Promise<unknown>;
  shutdown?: (opts?: { preserveTurns?: boolean }) => Promise<unknown>;
  currentAccount?: () => Promise<{ id?: string; email?: string; name?: string } | undefined>;
  fundedModels?: (
    userId: string,
    fresh?: boolean,
  ) => Promise<{ models?: FreecodeFundedModelEntry[] } | undefined>;
  accountUsage?: (
    userId?: string,
    todayOnly?: boolean,
  ) => Promise<{ usage?: FreecodeAccountUsageRaw } | undefined>;
  desktopFundedModel?: (
    userId: string,
    modelId: string,
    directory: string,
    signal?: AbortSignal,
  ) => Promise<unknown>;
  localAccountSlots?: (userId: string) => Promise<unknown[]>;
  /**
   * In the installed `runtime.mjs` this deletes the session's approval-mode
   * entry for any mode outside ask/auto/full, so passing an invalid mode
   * clears it. The exported alias in Kory's runtime interface is typed
   * narrowly, so clearing goes through a cast at the call site.
   */
  setSessionApprovalMode?: (sessionId: string, mode: FreecodeApprovalMode) => void;
  stopLocalTurn?: (pathId: string) => Promise<unknown>;
  api?: (
    method: string,
    path: string,
    body?: unknown,
    opts?: { signal?: AbortSignal; [key: string]: unknown },
  ) => Promise<unknown>;
}

interface FreecodeEngineMessagePart {
  type?: string;
  text?: string;
  reasoning?: string;
  [key: string]: unknown;
}

interface FreecodeEngineMessage {
  id?: string;
  type?: string;
  role?: string;
  text?: string;
  content?: string | FreecodeEngineMessagePart[];
  error?: unknown;
  finish?: string;
  status?: string;
  time?: {
    created?: number;
    completed?: number;
    end?: number;
  };
  tokens?: {
    input?: number;
    output?: number;
    reasoning?: number;
    inputTokens?: number;
    outputTokens?: number;
    cache?: {
      read?: number;
      write?: number;
    };
  };
  [key: string]: unknown;
}

interface FreecodeTestHooks {
  locate?: () => FreecodeInstallation | null;
  loadRuntime?: (install: FreecodeInstallation) => Promise<FreecodeRuntimeModule | null>;
  /** Overrides the Desktop-engine reachability probe (tests must not open sockets). */
  probeEngine?: (port: number) => Promise<boolean>;
  /** Overrides the authenticated direct engine HTTP attach (tests must not open sockets). */
  callEngineDirect?: (
    service: { port: number; password: string },
    method: string,
    path: string,
    body?: unknown,
    opts?: { signal?: AbortSignal },
  ) => Promise<unknown>;
  /** Overrides `readFreecodeServiceConfig` (tests must not read the real service.json). */
  readServiceConfig?: (install: FreecodeInstallation) => { port: number; password?: string } | null;
  pollIntervalMs?: number;
  idleTimeoutMs?: number;
  /** Safety ceiling for a continuously-busy turn; defaults to 30 min. */
  maxTurnMs?: number;
  /** Per-poll API timeout; defaults to 30 s. */
  pollTimeoutMs?: number;
}

const CATALOG_TTL_MS = 5 * 60_000;
const USAGE_TTL_MS = 60_000;
const FAILURE_BACKOFF_MS = 60_000;
const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_TURN_MS = 30 * 60_000;
const DEFAULT_POLL_TIMEOUT_MS = 30_000;
const ABORT_TEARDOWN_TIMEOUT_MS = 10_000;
const FREECODE_DOWNLOAD_URL = 'https://freecode.sh/download';

let cachedRuntime: { modulePath: string; mod: FreecodeRuntimeModule } | null = null;
let cachedRuntimeInitPromise: Promise<FreecodeRuntimeModule | null> | null = null;
let engineInitPromise: Promise<boolean> | null = null;
let engineInitializedForModule: FreecodeRuntimeModule | null = null;
/** Ports for which attach-mode was already proven, so later turns skip re-probing. */
const attachedEnginePorts = new Set<number>();
let testHooks: FreecodeTestHooks | null = null;

/** Desktop's own configured engine port (service.json), falling back to 49580. */
function desktopEnginePort(install: FreecodeInstallation): number {
  return readServiceConfigForInstall(install)?.port ?? FREECODE_DESKTOP_DEFAULT_PORT;
}

function readServiceConfigForInstall(install: FreecodeInstallation) {
  return testHooks?.readServiceConfig
    ? testHooks.readServiceConfig(install)
    : readFreecodeServiceConfig(install);
}

/**
 * Authenticated attach client for Desktop's already-running engine.
 *
 * Root cause of the post-attach-only-change 401: `runtime.mjs` keeps private
 * module state (`enginePort`, `snapshotPassword`, `relay`, `relayOrigin`,
 * `relayKey`, `configuredCatalog`, `placementEnvironment`) that is only set
 * inside `prepareEngine()`. In attach-only mode Kory skipped `prepareEngine()`,
 * so:
 *  - `enginePort` stayed `undefined` → `api()` skipped its direct-HTTP
 *    snapshot branch (`if (enginePort && GET ...)`) and `apiWithReferences()`
 *    threw `invalid_local_request`;
 *  - prompt polling (`GET /api/session/<id>/message?...`) routes through
 *    `readEngineSnapshot` → `request3({port: enginePort, password})` with an
 *    undefined port/password → HTTP 401 surfaced as
 *    `authentication_required` ("sign in a retry") even though the user is
 *    signed into Desktop — the sign-in session itself was never the problem;
 *  - `desktopFundedModel()` threw `authentication_required` because its
 *    owner check `relayBelongsTo(userId)` requires `relay`/`relaySubject`,
 *    only set by `startRelay()` inside `prepareEngine()`.
 * There is no exported read-only attach/bootstrap in `runtime.mjs` — invoking
 * `prepareEngine()` would rewrite `opencode.json`/`cli.json`, restart the
 * shared daemon and a fresh relay (exactly what attach-only avoided). So in
 * attach mode we bypass `mod.api` for engine traffic and call the running
 * engine over HTTP directly, authenticated with the `service.json` password
 * (same `Basic opencode:<password>` header `runtime.mjs` sends), without
 * touching Desktop's config, relay or daemon.
 */
let attachedService: { port: number; password: string } | null = null;
/**
 * True only after `initialize()`/`prepareEngine()` actually ran in this
 * process. `desktopFundedModel()` depends on relay state that only
 * `prepareEngine()` sets (`startRelay`), so it must never be called unless
 * this flag is set; an attach-mode process has no relay and the call throws
 * `authentication_required` even though the user is signed in to Desktop.
 */
let enginePreparedByUs = false;
/**
 * The engine answered the probe but no service password could be read, so we
 * can neither attach (no credential) nor safely fall through to the headless
 * start (that would restart a running Desktop engine). The turn surfaces an
 * honest error instead of calling relay-dependent APIs.
 */
let engineReachableWithoutPassword = false;

/** Never surface the runtime's raw relay error token to the user. */
function sanitizeFreecodeAuthError(err: unknown): string {
  const message = formatErrorMessage(err);
  if (message === 'authentication_required') {
    return 'the local Freecode engine session is not initialized in this process. Open the Freecode desktop app, sign in, and retry.';
  }
  return message;
}

function getAttachedService(
  install: FreecodeInstallation,
): { port: number; password: string } | null {
  const cfg = readServiceConfigForInstall(install);
  if (cfg?.password) return { port: cfg.port, password: cfg.password };
  return attachedService;
}

async function callEngineDirect(
  service: { port: number; password: string },
  method: string,
  path: string,
  body: unknown,
  options: { signal?: AbortSignal } = {},
): Promise<unknown> {
  if (testHooks?.callEngineDirect)
    return testHooks.callEngineDirect(service, method, path, body, options);
  return callFreecodeEngineDirect(service, method, path, body, options);
}

function isAttachedEngineService(service: { port: number; password: string } | null): service is {
  port: number;
  password: string;
} {
  return Boolean(service?.password);
}

/**
 * Always re-probe: a port attached earlier (or started by Koryphaios) can die
 * when the user quits the Desktop GUI, closing its engine daemon. Caching
 * "reachable" forever would strand every later turn on a dead port instead of
 * falling through to the headless `initialize()`/`prepareEngine()` start
 * below. The probe is a single 1.5s-bounded localhost GET per turn.
 */
async function isDesktopEngineReachable(
  install: FreecodeInstallation,
  port: number,
): Promise<boolean> {
  const probe = async () =>
    testHooks?.probeEngine ? testHooks.probeEngine(port) : await probeFreecodeEngine(port);
  let reachable = await probe();
  if (!reachable && attachedEnginePorts.has(port)) {
    // A port that attached successfully earlier flaking once under load must
    // not flip a working attach into the headless/relay path. Retry once
    // (short) before declaring the engine down.
    reachable = await probe();
  }
  if (reachable) attachedEnginePorts.add(port);
  else attachedEnginePorts.delete(port);
  return reachable;
}

function resolveInstallation(): FreecodeInstallation | null {
  return testHooks?.locate ? testHooks.locate() : locateFreecodeInstallation();
}

async function loadRuntimeModule(
  install: FreecodeInstallation,
): Promise<FreecodeRuntimeModule | null> {
  if (testHooks?.loadRuntime) {
    return testHooks.loadRuntime(install);
  }

  if (install.kind !== 'desktop' || !install.runtimeModulePath) return null;

  if (cachedRuntime?.modulePath === install.runtimeModulePath) {
    return cachedRuntime.mod;
  }

  if (cachedRuntimeInitPromise) {
    return cachedRuntimeInitPromise;
  }

  cachedRuntimeInitPromise = (async () => {
    try {
      // `runtime.mjs` snapshots process.env at module load (FREECODE_CLIENT,
      // FREECODE_HOME, FREECODE_LOCAL_PORT, …). Apply the patch only around
      // the dynamic import and restore the original environment afterwards so
      // Koryphaios never permanently carries Desktop's env. The port is
      // Desktop's own configured port — never a Kory-only port that would
      // make `prepareEngine()` rewrite Desktop's shared service.json.
      // NOTE: `import()` is queued as a microtask/next tick by the loader, so
      // restoring synchronously after *starting* it is safe only if the module
      // body runs before the restore. To be certain, await the import inside
      // the patched window.
      const envPatch = buildFreecodeRuntimeEnv(install, { port: desktopEnginePort(install) });
      const mod = await withFreecodeRuntimeEnv(envPatch, async () => {
        return (await import(
          pathToFileURL(install.runtimeModulePath!).href
        )) as FreecodeRuntimeModule;
      });
      if (typeof mod.currentAccount !== 'function' || typeof mod.fundedModels !== 'function') {
        providerLog.warn('freecode-desktop: runtime.mjs missing required exports (update drift?)');
        return null;
      }
      cachedRuntime = { modulePath: install.runtimeModulePath!, mod };
      return mod;
    } catch (err) {
      providerLog.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'freecode-desktop: failed to load runtime.mjs headless',
      );
      return null;
    } finally {
      cachedRuntimeInitPromise = null;
    }
  })();

  return cachedRuntimeInitPromise;
}

/**
 * Ensure the OpenCode v2 engine is usable.
 *
 * Attach-first: when Desktop's engine is already reachable on its own
 * configured port, `mod.api` talks to it directly (the runtime reads the
 * service password/port itself via the engine CLI) and `initialize()` /
 * `prepareEngine()` must NOT run — they rewrite `opencode.json`/`cli.json`,
 * would `service set port` + restart the shared daemon, and restart the
 * in-process relay. Only when nothing is listening do we initialize the
 * shared-config engine (still on Desktop's own port, so `service.json` is
 * left byte-identical).
 */
async function ensureEngineInitialized(
  mod: FreecodeRuntimeModule,
  install: FreecodeInstallation,
): Promise<boolean> {
  const port = desktopEnginePort(install);
  if (await isDesktopEngineReachable(install, port)) {
    // Attach mode: keep the authenticated direct service (port+password from
    // service.json) so engine calls bypass the uninitialized `mod.api` state
    // described above. If no password is available we cannot authenticate.
    // Retry the password read once (Desktop may be mid-write); if it is still
    // missing we must NOT fall through to headless initialize() (that would
    // restart a running Desktop engine) nor to desktopFundedModel() (no relay
    // in this process). Surface an honest error from streamResponse instead.
    let cfg = readServiceConfigForInstall(install);
    if (!cfg?.password) cfg = readServiceConfigForInstall(install);
    if (cfg?.password) {
      attachedService = { port: cfg.port, password: cfg.password };
      engineReachableWithoutPassword = false;
      engineInitializedForModule = mod;
      return true;
    }
    if (testHooks?.callEngineDirect || testHooks?.readServiceConfig) {
      // Test doubles may provide the service via callEngineDirect/readServiceConfig
      // only; treat attach as proven without a password file.
      engineInitializedForModule = mod;
      return true;
    }
    providerLog.warn(
      'freecode-desktop: engine reachable but no service password found after retry; refusing relay-dependent fallback',
    );
    engineReachableWithoutPassword = true;
    engineInitializedForModule = mod;
    return true;
  }
  engineReachableWithoutPassword = false;

  // Nothing is listening (GUI closed / engine died after an earlier attach or
  // Kory-started run): drop the initialized marker so the headless start below
  // re-runs instead of trusting a dead engine.
  if (engineInitializedForModule === mod) engineInitializedForModule = null;

  if (engineInitPromise) {
    return engineInitPromise;
  }

  engineInitPromise = (async () => {
    try {
      if (typeof mod.initialize === 'function') {
        const ok = await mod.initialize();
        if (!ok) {
          return false;
        }
      } else if (typeof mod.prepareEngine === 'function') {
        const prepared = await mod.prepareEngine();
        if (!prepared) {
          return false;
        }
      }
      engineInitializedForModule = mod;
      // initialize() in the installed runtime is Boolean(await prepareEngine()),
      // which starts the relay and the shared engine daemon on Desktop's own
      // port. Only now is desktopFundedModel() safe to call.
      enginePreparedByUs = true;
      attachedService = null;
      attachedEnginePorts.add(port);
      return true;
    } catch (err) {
      providerLog.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'freecode-desktop: engine initialization failed',
      );
      return false;
    } finally {
      engineInitPromise = null;
    }
  })();

  return engineInitPromise;
}

function unwrapApiData<T>(response: unknown): T | undefined {
  if (!response || typeof response !== 'object') return undefined;
  const record = response as Record<string, unknown>;
  if ('data' in record) {
    return record.data as T;
  }
  return response as T;
}

function formatErrorMessage(err: unknown): string {
  if (typeof err === 'string' && err.trim()) return err.trim();
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  if (err && typeof err === 'object') {
    const rec = err as Record<string, unknown>;
    if (typeof rec.message === 'string' && rec.message.trim()) return rec.message.trim();
    if (typeof rec.error === 'string' && rec.error.trim()) return rec.error.trim();
    if (typeof rec.code === 'string' && rec.code.trim()) return rec.code.trim();
    try {
      return JSON.stringify(rec);
    } catch {
      return 'Unknown Freecode engine error';
    }
  }
  return 'Unknown Freecode engine error';
}

function extractBlockText(blocks: ProviderContentBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === 'text' && block.text) {
      parts.push(block.text);
    } else if (block.type === 'tool_use') {
      parts.push(`[Tool call: ${block.toolName ?? 'tool'}]`);
    } else if (block.type === 'tool_result') {
      if (block.toolOutput) parts.push(`[Tool result: ${block.toolOutput}]`);
    }
  }
  return parts.join('\n').trim();
}

/** Serialize StreamRequest system prompt + messages into a clean prompt string for OpenCode v2. */
export function formatFreecodePrompt(request: StreamRequest): string {
  const sections: string[] = [];

  const system = request.systemPrompt?.trim();
  if (system) {
    sections.push(`System:\n${system}`);
  }

  // Cross-provider handoff: this adapter always creates a fresh native
  // engine session and replays the full canonical transcript, so it can
  // never reuse a stale session — but foreign reasoning/orphaned tool
  // results must still be stripped before serialization (see
  // `projectMessagesForProvider`). Idempotent for already-projected input.
  const projectedMessages = projectMessagesForProvider(request.messages, 'freecode-desktop');

  for (const msg of projectedMessages) {
    const text =
      typeof msg.content === 'string'
        ? msg.content.trim()
        : Array.isArray(msg.content)
          ? extractBlockText(msg.content)
          : '';
    if (!text) continue;

    if (msg.role === 'user') {
      sections.push(`User:\n${text}`);
    } else if (msg.role === 'assistant') {
      sections.push(`Assistant:\n${text}`);
    } else if (msg.role === 'system') {
      sections.push(`System:\n${text}`);
    } else if (msg.role === 'tool') {
      sections.push(`Tool (${msg.tool_call_id ?? 'result'}):\n${text}`);
    }
  }

  if (sections.length === 0) return '';
  // If there is only a single user message and no system prompt, send it cleanly without role prefix.
  if (
    sections.length === 1 &&
    !system &&
    request.messages.length === 1 &&
    request.messages[0]?.role === 'user'
  ) {
    const only = request.messages[0].content;
    return typeof only === 'string' ? only.trim() : extractBlockText(only);
  }
  return sections.join('\n\n');
}

function resolveModelId(
  requested: string | undefined,
  available: readonly FreecodeFundedModelEntry[],
): string {
  const normalized = (requested ?? '').trim().replace(/^freecode-desktop\//, '');
  if (normalized) {
    if (available.length === 0 || available.some((m) => m.id === normalized)) {
      return normalized;
    }
    return normalized;
  }
  if (available.some((m) => m.id === 'free')) return 'free';
  return available[0]?.id ?? 'free';
}

function resolveApprovalMode(config: ProviderConfig): FreecodeApprovalMode {
  const candidate = (config as ProviderConfig & { approvalMode?: unknown }).approvalMode;
  if (candidate === 'ask' || candidate === 'auto' || candidate === 'full') {
    return candidate;
  }
  return 'auto';
}

interface ExtractedTurnSnapshot {
  text: string;
  reasoning: string;
  tokensIn?: number;
  tokensOut?: number;
  tokensCacheRead?: number;
  tokensCacheWrite?: number;
  completed: boolean;
  error?: string;
  /** Engine-reported active/busy/tool-running state (keeps the idle timer honest). */
  busy: boolean;
  /** Raw finish marker from the engine, mapped by the caller. */
  finish?: string;
}

/** Map an engine finish marker onto Koryphaios's provider finish reasons. */
export function mapFreecodeFinishReason(
  raw: string | undefined,
): 'end_turn' | 'max_tokens' | 'stop' {
  const normalized = (raw ?? '').trim().toLowerCase();
  if (
    normalized === 'max_tokens' ||
    normalized === 'max_output_tokens' ||
    normalized === 'length' ||
    normalized === 'max_length' ||
    normalized === 'truncated'
  ) {
    return 'max_tokens';
  }
  if (normalized === 'stop') return 'stop';
  return 'end_turn';
}

function extractTurnSnapshot(messages: readonly FreecodeEngineMessage[]): ExtractedTurnSnapshot {
  // Engine returns `order=desc` (newest first); reverse to chronological order.
  const ordered = [...messages].reverse();

  let text = '';
  let reasoning = '';
  let tokensIn: number | undefined;
  let tokensOut: number | undefined;
  let tokensCacheRead: number | undefined;
  let tokensCacheWrite: number | undefined;
  let completed = false;
  let error: string | undefined;
  let busy = false;
  let finish: string | undefined;

  for (const msg of ordered) {
    const msgType = msg.type ?? msg.role;

    if (msgType === 'end' || msgType === 'turn_end') {
      completed = true;
      if (msg.finish) finish = msg.finish;
      if (msg.error) {
        error = formatErrorMessage(msg.error);
      }
      continue;
    }

    // Non-assistant rows can still prove the engine is working: a fresh
    // tool/step row, or any row whose status says the turn is in flight.
    const status = (msg.status ?? '').trim().toLowerCase();
    if (
      status === 'busy' ||
      status === 'running' ||
      status === 'pending' ||
      status === 'in_progress'
    ) {
      busy = true;
    }
    if (
      msgType === 'tool' ||
      msgType === 'tool_use' ||
      msgType === 'step' ||
      msgType === 'tool_result'
    ) {
      busy = true;
    }

    if (msgType !== 'assistant') continue;

    if (msg.finish) finish = msg.finish;

    if (msg.error) {
      error = formatErrorMessage(msg.error);
      completed = true;
    }

    if (typeof msg.content === 'string') {
      text += msg.content;
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'text' && typeof part.text === 'string') {
          text += part.text;
        } else if (part.type === 'reasoning') {
          if (typeof part.text === 'string') reasoning += part.text;
          else if (typeof part.reasoning === 'string') reasoning += part.reasoning;
        }
      }
    } else if (typeof msg.text === 'string') {
      text += msg.text;
    }

    if (msg.tokens && typeof msg.tokens === 'object') {
      const input = msg.tokens.input ?? msg.tokens.inputTokens;
      const output = msg.tokens.output ?? msg.tokens.outputTokens;
      if (typeof input === 'number' && Number.isFinite(input)) tokensIn = input;
      if (typeof output === 'number' && Number.isFinite(output)) tokensOut = output;
      if (typeof msg.tokens.cache?.read === 'number' && Number.isFinite(msg.tokens.cache.read)) {
        tokensCacheRead = msg.tokens.cache.read;
      }
      if (typeof msg.tokens.cache?.write === 'number' && Number.isFinite(msg.tokens.cache.write)) {
        tokensCacheWrite = msg.tokens.cache.write;
      }
    }

    if (
      msg.time?.completed ||
      msg.time?.end ||
      msg.finish === 'stop' ||
      msg.finish === 'end_turn' ||
      msg.finish === 'max_tokens' ||
      msg.status === 'completed' ||
      msg.status === 'done'
    ) {
      completed = true;
    }
  }

  return {
    text,
    reasoning,
    tokensIn,
    tokensOut,
    tokensCacheRead,
    tokensCacheWrite,
    completed,
    error,
    busy,
    finish,
  };
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Call the runtime `api` with a hard per-call timeout raced against the
 * caller's abort signal, so a hung GET/POST can never stall the turn loop.
 * The runtime's own `api` accepts an `{signal}` option (forwarded to the
 * engine CLI / fetch); the race is the backstop for implementations that
 * ignore it.
 */
async function callRuntimeApi(
  mod: FreecodeRuntimeModule,
  method: string,
  path: string,
  body: unknown,
  options: { signal?: AbortSignal; timeoutMs?: number; install?: FreecodeInstallation } = {},
): Promise<unknown> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) controller.abort(options.signal.reason);
  else options.signal?.addEventListener('abort', onOuterAbort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new Error(`Freecode ${method} ${path} timed out`)),
    timeoutMs,
  );
  timer.unref?.();
  try {
    // Attach mode (engine already running, prepareEngine skipped): `mod.api`'s
    // direct-HTTP snapshot paths need the uninitialized `enginePort`/relay
    // state, so route engine traffic to the running engine directly with the
    // service.json password instead. Falls back to mod.api when not attached.
    const service = options.install
      ? getAttachedService(options.install)
      : isAttachedEngineService(attachedService)
        ? attachedService
        : null;
    if (service) {
      return await callEngineDirect(service, method, path, body, { signal: controller.signal });
    }
    if (typeof mod.api !== 'function') throw new Error('Freecode runtime api is unavailable');
    return await mod.api(method, path, body, { signal: controller.signal });
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onOuterAbort);
  }
}

/** Bounded abort: resolves (never rejects) once the interrupt lands or the deadline passes. */
async function abortRemoteTurn(
  mod: FreecodeRuntimeModule,
  pathId: string,
  timeoutMs = ABORT_TEARDOWN_TIMEOUT_MS,
): Promise<void> {
  const attempt = (async () => {
    try {
      if (typeof mod.stopLocalTurn === 'function') {
        await mod.stopLocalTurn(pathId);
        return;
      }
    } catch {
      // Fall back to direct interrupt API call below.
    }
    try {
      if (isAttachedEngineService(attachedService)) {
        await callEngineDirect(
          attachedService,
          'POST',
          `/api/session/${pathId}/interrupt`,
          {},
          {
            signal: AbortSignal.timeout(timeoutMs),
          },
        );
      } else {
        await mod.api?.(
          'POST',
          `/api/session/${pathId}/interrupt`,
          {},
          { signal: AbortSignal.timeout(timeoutMs) },
        );
      }
    } catch {
      // Best-effort abort.
    }
  })();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
    timer.unref?.();
  });
  await Promise.race([attempt, deadline]);
  if (timer) clearTimeout(timer);
}

function clearSessionApprovalMode(mod: FreecodeRuntimeModule, sessionId: string): void {
  try {
    // Installed runtime deletes the entry for any non-ask/auto/full mode.
    mod.setSessionApprovalMode?.(sessionId, '' as FreecodeApprovalMode);
  } catch (err) {
    providerLog.warn(
      { err: err instanceof Error ? err.message : String(err), sessionId },
      'freecode-desktop: failed to clear session approval mode',
    );
  }
}

async function cleanupDisposableSession(
  mod: FreecodeRuntimeModule,
  pathId: string,
  rawSessionId: string,
  timeoutMs = ABORT_TEARDOWN_TIMEOUT_MS,
  install?: FreecodeInstallation,
): Promise<void> {
  clearSessionApprovalMode(mod, rawSessionId);
  try {
    await callRuntimeApi(mod, 'DELETE', `/api/session/${pathId}`, undefined, {
      timeoutMs,
      install,
    });
  } catch (err) {
    providerLog.warn(
      { err: err instanceof Error ? err.message : String(err), pathId },
      'freecode-desktop: failed to delete disposable session',
    );
  }
}

/** Cached live usage snapshot for Koryphaios's `/api/billing/live` & usage dashboard. */
let usageCache: { fetchedAt: number; data: FreecodeUsageSummary | null } = {
  fetchedAt: 0,
  data: null,
};

export async function getFreecodeUsageSnapshot(options?: {
  fresh?: boolean;
}): Promise<FreecodeUsageSummary | null> {
  const now = Date.now();
  if (!options?.fresh && usageCache.fetchedAt > 0 && now - usageCache.fetchedAt < USAGE_TTL_MS) {
    return usageCache.data;
  }

  const install = resolveInstallation();
  if (!install || install.kind !== 'desktop' || !install.hasSessionFile) {
    usageCache = { fetchedAt: now, data: null };
    return null;
  }

  try {
    const mod = await loadRuntimeModule(install);
    if (!mod?.currentAccount || !mod.accountUsage) {
      usageCache = { fetchedAt: now, data: null };
      return null;
    }
    const account = await mod.currentAccount();
    if (!account?.id) {
      usageCache = { fetchedAt: now, data: null };
      return null;
    }
    const response = await mod.accountUsage(account.id, false);
    const parsed = parseFreecodeAccountUsage(response?.usage);
    usageCache = { fetchedAt: now, data: parsed };
    return parsed;
  } catch (err) {
    providerLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'freecode-desktop: usage probe failed (negative-cached)',
    );
    usageCache = { fetchedAt: now, data: null };
    return null;
  }
}

export function setFreecodeTestHooksForTesting(hooks: FreecodeTestHooks | null): void {
  testHooks = hooks;
}

export function resetFreecodeDesktopCachesForTesting(): void {
  cachedRuntime = null;
  cachedRuntimeInitPromise = null;
  engineInitPromise = null;
  engineInitializedForModule = null;
  attachedEnginePorts.clear();
  attachedService = null;
  enginePreparedByUs = false;
  engineReachableWithoutPassword = false;
  usageCache = { fetchedAt: 0, data: null };
  testHooks = null;
}

export class FreecodeDesktopProvider implements Provider {
  readonly name: ProviderName = 'freecode-desktop';
  config: ProviderConfig;
  private cachedModels: ModelDef[] | null = null;
  private lastModelsFetchAt = 0;

  constructor(config: ProviderConfig) {
    this.config = config;
  }

  isAvailable(): boolean {
    return resolveInstallation() !== null;
  }

  getModelDiscoveryError(): string {
    return 'Freecode Desktop owns the live funded catalogue in the installed app; this adapter serves the signed-in account model list from that local runtime and falls back to a verified baseline, so there is no external catalogue to poll.';
  }

  listModels(): ModelDef[] {
    const install = resolveInstallation();
    if (!install) return [];

    if (this.cachedModels && Date.now() - this.lastModelsFetchAt < CATALOG_TTL_MS) {
      return this.cachedModels;
    }

    // Trigger background refresh for live funded catalog when desktop runtime is present.
    if (
      install.kind === 'desktop' &&
      install.hasSessionFile &&
      Date.now() - this.lastModelsFetchAt >= FAILURE_BACKOFF_MS
    ) {
      void this.refreshModelsFromRuntime(install);
    }

    // Immediately return the verified baseline catalog so cold start is never empty.
    return (
      this.cachedModels ?? modelsFromFreecodeCatalog(FREECODE_BASELINE_DESKTOP_MODELS, install.kind)
    );
  }

  private async refreshModelsFromRuntime(install: FreecodeInstallation): Promise<void> {
    // Advance timestamp first to negative-cache failures and prevent retry storms.
    this.lastModelsFetchAt = Date.now();
    try {
      const mod = await loadRuntimeModule(install);
      if (!mod?.currentAccount || !mod.fundedModels) return;
      const account = await mod.currentAccount();
      if (!account?.id) return;
      const catalog = await mod.fundedModels(account.id, false);
      if (Array.isArray(catalog?.models) && catalog.models.length > 0) {
        this.cachedModels = modelsFromFreecodeCatalog(catalog.models, install.kind);
      }
    } catch (err) {
      providerLog.debug(
        { err: err instanceof Error ? err.message : String(err) },
        'freecode-desktop: live model catalog refresh failed (using baseline)',
      );
    }
  }

  async *streamResponse(request: StreamRequest): AsyncGenerator<ProviderEvent> {
    const install = resolveInstallation();
    if (!install) {
      yield {
        type: 'error',
        error: `Freecode is not installed. Download the Freecode desktop app at ${FREECODE_DOWNLOAD_URL}, sign in, and retry.`,
      };
      return;
    }

    if (!install.hasSessionFile) {
      yield {
        type: 'error',
        error:
          install.kind === 'desktop'
            ? 'Freecode desktop app is installed, but no sign-in session was found yet. Sign in to the Freecode desktop app and retry.'
            : `Freecode CLI is installed, but no sign-in session was found yet. Run \`freecode login\` (or install the Freecode desktop app at ${FREECODE_DOWNLOAD_URL}), sign in, and retry.`,
      };
      return;
    }

    if (install.kind === 'cli') {
      yield {
        type: 'error',
        error: `Headless streaming turns require the Freecode desktop app (${FREECODE_DOWNLOAD_URL}). The standalone Freecode CLI rejects non-TTY/piped execution ("Open freecode in an interactive terminal. Piped or headless execution is not supported.").`,
      };
      return;
    }

    const promptText = formatFreecodePrompt(request);
    if (!promptText) {
      yield {
        type: 'error',
        error: 'Cannot send an empty prompt to Freecode Desktop.',
      };
      return;
    }

    const mod = await loadRuntimeModule(install);
    if (!mod || typeof mod.api !== 'function' || typeof mod.currentAccount !== 'function') {
      yield {
        type: 'error',
        error: `Failed to load the Freecode desktop runtime headless. Reinstall or update the Freecode desktop app at ${FREECODE_DOWNLOAD_URL} and retry.`,
      };
      return;
    }

    const initialized = await ensureEngineInitialized(mod, install);
    if (!initialized) {
      yield {
        type: 'error',
        error:
          'Freecode desktop engine failed to initialize. Ensure you are signed in to the Freecode desktop app and retry.',
      };
      return;
    }

    let account: { id?: string; email?: string; name?: string } | undefined;
    try {
      account = await mod.currentAccount();
    } catch (err) {
      if (request.signal?.aborted) return;
      yield {
        type: 'error',
        error: `Freecode account session check failed: ${sanitizeFreecodeAuthError(err)}. Sign in to the Freecode desktop app and retry.`,
      };
      return;
    }
    if (!account?.id) {
      yield {
        type: 'error',
        error:
          'No active Freecode account session was found. Sign in to the Freecode desktop app and retry.',
      };
      return;
    }

    const cwd = request.workingDirectory?.trim() || process.cwd();
    const approvalMode = resolveApprovalMode(this.config);

    let availableModels: FreecodeFundedModelEntry[] = [...FREECODE_BASELINE_DESKTOP_MODELS];
    if (typeof mod.fundedModels === 'function') {
      try {
        const catalog = await mod.fundedModels(account.id, false);
        if (Array.isArray(catalog?.models) && catalog.models.length > 0) {
          availableModels = catalog.models;
        }
      } catch {
        // Fall back to baseline catalog if live fetch fails transiently.
      }
    }

    const modelId = resolveModelId(request.model, availableModels);
    let modelSpec: unknown = modelId;
    if (attachedService) {
      // Attach mode: `desktopFundedModel()` requires this process's relay
      // (`relayBelongsTo` throws `authentication_required` when prepareEngine
      // was skipped). Desktop's own engine already has its relay-backed
      // funded model catalog configured, so pass the engine model ref
      // `{providerID:'freecode', id}` directly (FUNDED_MODEL in runtime.mjs).
      modelSpec = { providerID: 'freecode', id: modelId };
    } else if (engineReachableWithoutPassword) {
      // Engine is up but no service password could be read after a retry, so
      // we can neither attach-authenticated nor use the relay-dependent
      // funded-model call. Fail honestly instead of surfacing the raw
      // `authentication_required` token from a relay that never started here.
      yield {
        type: 'error',
        error:
          'Freecode desktop engine is running but its local service credential could not be read. Restart the Freecode desktop app and retry.',
      };
      return;
    } else if (enginePreparedByUs && typeof mod.desktopFundedModel === 'function') {
      // Only safe after initialize()/prepareEngine() ran in this process and
      // started the relay `desktopFundedModel()` checks ownership against.
      try {
        modelSpec = await mod.desktopFundedModel(account.id, modelId, cwd, request.signal);
      } catch (err) {
        if (request.signal?.aborted) return;
        yield {
          type: 'error',
          error: `Freecode model "${modelId}" is unavailable: ${sanitizeFreecodeAuthError(err)}`,
        };
        return;
      }
    } else {
      // Not prepared in this process and not attached: never call the
      // relay-dependent funded-model API. Use the direct engine model ref
      // (same shape attach mode uses); engine calls route via mod.api only
      // once a service password appears / prepare has run.
      modelSpec = { providerID: 'freecode', id: modelId };
    }

    if (request.signal?.aborted) {
      return;
    }

    let sessionId: string | undefined;
    let encodedSessionId: string | undefined;
    let aborted = false;
    let abortSettled = false;
    const settleAbort = async () => {
      if (abortSettled || !encodedSessionId) return;
      abortSettled = true;
      await abortRemoteTurn(mod, encodedSessionId);
    };

    const pollTimeoutMs = testHooks?.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;

    try {
      const created = await callRuntimeApi(
        mod,
        'POST',
        '/api/session',
        {
          location: { directory: cwd },
          model: modelSpec,
          agent: 'build',
          approvalMode,
        },
        { signal: request.signal, timeoutMs: pollTimeoutMs, install },
      );
      const sessionObj = unwrapApiData<{ id?: string }>(created);
      sessionId = sessionObj?.id;
      if (!sessionId || typeof sessionId !== 'string') {
        yield {
          type: 'error',
          error: 'Freecode desktop engine did not return a session id.',
        };
        return;
      }

      encodedSessionId = encodeURIComponent(sessionId);

      if (typeof mod.setSessionApprovalMode === 'function') {
        mod.setSessionApprovalMode(sessionId, approvalMode);
      }

      if (request.signal?.aborted) {
        aborted = true;
        await settleAbort();
        return;
      }

      await callRuntimeApi(
        mod,
        'POST',
        `/api/session/${encodedSessionId}/prompt`,
        { text: promptText },
        { signal: request.signal, timeoutMs: pollTimeoutMs, install },
      );

      const pollIntervalMs = testHooks?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
      const idleTimeoutMs = testHooks?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
      const maxTurnMs = testHooks?.maxTurnMs ?? DEFAULT_MAX_TURN_MS;
      const turnStartedAt = Date.now();
      let lastActivityAt = turnStartedAt;
      let emittedTextLen = 0;
      let emittedReasoningLen = 0;
      let emittedUsageKey = '';
      let thinkingOpen = false;

      // Only flag the abort here; the loop (or the finally teardown below)
      // awaits the interrupt before DELETE, so DELETE never races ahead.
      const onAbort = () => {
        aborted = true;
      };
      request.signal?.addEventListener('abort', onAbort, { once: true });

      try {
        while (true) {
          if (aborted || request.signal?.aborted) {
            aborted = true;
            await settleAbort();
            return;
          }

          const rawMessages = await callRuntimeApi(
            mod,
            'GET',
            `/api/session/${encodedSessionId}/message?limit=100&order=desc`,
            undefined,
            { signal: request.signal, timeoutMs: pollTimeoutMs, install },
          );
          const list = unwrapApiData<FreecodeEngineMessage[]>(rawMessages);
          const messages = Array.isArray(list) ? list : [];
          const snapshot = extractTurnSnapshot(messages);

          let sawProgress = false;

          if (snapshot.reasoning.length > emittedReasoningLen) {
            const delta = snapshot.reasoning.slice(emittedReasoningLen);
            emittedReasoningLen = snapshot.reasoning.length;
            thinkingOpen = true;
            sawProgress = true;
            yield { type: 'thinking_delta', thinking: delta };
          }

          if (snapshot.text.length > emittedTextLen) {
            if (thinkingOpen) {
              thinkingOpen = false;
              yield { type: 'thinking_stop' };
            }
            const delta = snapshot.text.slice(emittedTextLen);
            emittedTextLen = snapshot.text.length;
            sawProgress = true;
            yield { type: 'content_delta', content: delta };
          }

          if (snapshot.tokensIn !== undefined || snapshot.tokensOut !== undefined) {
            const usageKey = `${snapshot.tokensIn ?? ''}:${snapshot.tokensOut ?? ''}:${snapshot.tokensCacheRead ?? ''}:${snapshot.tokensCacheWrite ?? ''}`;
            if (usageKey !== emittedUsageKey) {
              emittedUsageKey = usageKey;
              sawProgress = true;
              yield {
                type: 'usage_update',
                ...(snapshot.tokensIn !== undefined ? { tokensIn: snapshot.tokensIn } : {}),
                ...(snapshot.tokensOut !== undefined ? { tokensOut: snapshot.tokensOut } : {}),
                ...(snapshot.tokensCacheRead !== undefined
                  ? { tokensCacheRead: snapshot.tokensCacheRead }
                  : {}),
                ...(snapshot.tokensCacheWrite !== undefined
                  ? { tokensCacheWrite: snapshot.tokensCacheWrite }
                  : {}),
                usagePrecision: 'provider-reported',
              };
            }
          }

          // Busy/tool-running counts as activity: a long tool call with no new
          // text must not trip the idle timer. The max-turn ceiling below still
          // kills a genuinely wedged turn.
          if (sawProgress || snapshot.busy) {
            lastActivityAt = Date.now();
          }

          if (snapshot.error) {
            if (thinkingOpen) {
              thinkingOpen = false;
              yield { type: 'thinking_stop' };
            }
            yield {
              type: 'error',
              error: snapshot.error,
            };
            return;
          }

          if (snapshot.completed) {
            if (thinkingOpen) {
              thinkingOpen = false;
              yield { type: 'thinking_stop' };
            }
            yield {
              type: 'complete',
              finishReason: mapFreecodeFinishReason(snapshot.finish),
            };
            return;
          }

          const now = Date.now();
          if (now - lastActivityAt >= idleTimeoutMs || now - turnStartedAt >= maxTurnMs) {
            await abortRemoteTurn(mod, encodedSessionId);
            yield {
              type: 'error',
              error: 'Freecode desktop turn timed out waiting for output.',
              errorTransient: true,
            };
            return;
          }

          await sleepAbortable(pollIntervalMs, request.signal);
        }
      } finally {
        request.signal?.removeEventListener('abort', onAbort);
      }
    } catch (err) {
      if (aborted || request.signal?.aborted) {
        return;
      }
      yield {
        type: 'error',
        error: `Freecode desktop turn failed: ${formatErrorMessage(err)}`,
      };
    } finally {
      if (encodedSessionId) {
        // Abort/teardown ordering: when the caller aborted (or the loop
        // returned via the abort path above without awaiting), await the
        // interrupt — bounded — before DELETE so it cannot race ahead.
        if (aborted || request.signal?.aborted) {
          await settleAbort();
        }
        await cleanupDisposableSession(
          mod,
          encodedSessionId,
          sessionId ?? encodedSessionId,
          ABORT_TEARDOWN_TIMEOUT_MS,
          install,
        );
      }
    }
  }
}
