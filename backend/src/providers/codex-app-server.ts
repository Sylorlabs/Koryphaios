import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { dirname } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { serverLog } from '../logger';
import { laneWrap } from '../runtime/lanes';
import { getKoryCodexHome } from './auth-utils';
import { whichBinary } from './cli-detection';
import { buildProviderCliEnv } from './cli-environment';
import { ensureManagedCliDirectory } from './managed-cli-storage';
import { terminateChildProcess } from './terminate-child';
import { isUnix } from '../runtime/platform';

export interface CodexAppServerModel {
  model?: string;
  id?: string;
  displayName?: string;
  hidden?: boolean;
  supportedReasoningEfforts?: Array<{ reasoningEffort?: string } | null>;
  /** Modern app-server `model/list` field: objects like
   *  `{ id: 'priority', name: 'Fast', description: ... }` or `{ id: 'ultrafast', ... }`. */
  serviceTiers?: unknown[];
  /** Older `model/list` field: an array of tier id strings. */
  supportedServiceTiers?: unknown[];
  additionalSpeedTiers?: unknown[];
  defaultServiceTier?: string | null;
  inputModalities?: string[];
  isDefault?: boolean;
}

type JsonRpcResponse = {
  id?: number | string;
  result?: unknown;
  error?: { code?: number; message?: string };
  method?: string;
  emittedAtMs?: unknown;
  params?: unknown;
};

export class CodexRpcError extends Error {
  constructor(
    readonly code: number | undefined,
    readonly rpcMessage: string,
  ) {
    super('Codex app-server request failed');
  }
}

interface CodexAppServerOptions {
  /** Probe an existing user CLI profile without creating or changing its directory. */
  discovery?: {
    spawnChild: typeof spawn;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
  };
  /** A dedicated app-server for one inference invocation. */
  inference?: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    spawnChild: typeof spawn;
    onNotification(method: string, params: unknown, emittedAtMs?: number): void;
    onFailure(error: Error): void;
    onStderr(chunk: Buffer): void;
  };
}

interface CodexAppServerInfo {
  userAgent?: string;
}

export type CodexAccount = {
  type: 'chatgpt' | 'apiKey' | 'personalAccessToken' | string;
  email?: string | null;
  planType?: string | null;
};

export type CodexManagedAuthStatus = {
  account: CodexAccount | null;
  requiresOpenaiAuth: boolean;
};

export type CodexAccountUsage = {
  summary?: {
    lifetimeTokens?: number | null;
    peakDailyTokens?: number | null;
    currentStreakDays?: number | null;
  };
  dailyUsageBuckets?: Array<{ startDate?: string; tokens?: number }> | null;
};

export type CodexRateLimits = {
  rateLimits?: {
    planType?: string | null;
    primary?: { usedPercent?: number; windowMinutes?: number; resetsAt?: number } | null;
    secondary?: { usedPercent?: number; windowMinutes?: number; resetsAt?: number } | null;
    credits?: { hasCredits?: boolean; unlimited?: boolean; balance?: string | null } | null;
  } | null;
};

type LoginCompletion = {
  loginId: string | null;
  success: boolean;
  error: string | null;
};

const IDLE_SHUTDOWN_MS = 2 * 60_000;
const MAX_JSONL_FRAME_BYTES = 1024 * 1024;

/**
 * Local JSON-RPC client for the official Codex app-server. Account operations
 * can reuse a process. An inference invocation gets a dedicated process.
 *
 * The app-server owns ChatGPT OAuth, its callback listener, token persistence,
 * refreshes, and all upstream headers. Koryphaios only sends local JSON-RPC.
 */
export class CodexAppServer {
  private child: ChildProcessWithoutNullStreams | null = null;
  private started: Promise<CodexAppServerInfo> | null = null;
  private shutdown?: Promise<void>;
  private inferenceClosed = false;
  private initialized = false;
  private nextId = 1;
  private buffer = '';
  private bufferBytes = 0;
  private readonly notifications = new EventEmitter();
  private readonly pending = new Map<
    number,
    {
      resolve: (result: unknown) => void;
      reject: (error: Error) => void;
      timeout: ReturnType<typeof setTimeout>;
    }
  >();
  private idleShutdown: ReturnType<typeof setTimeout> | null = null;
  private loginWaiters = 0;
  private readonly loginWaiterFailures = new Set<(error: Error) => void>();

  constructor(
    private readonly codexHome = getKoryCodexHome(),
    private readonly binaryOverride?: string,
    private readonly options: CodexAppServerOptions = {},
  ) {}

  async account(refreshToken = false): Promise<CodexManagedAuthStatus> {
    const result = (await this.request('account/read', { refreshToken })) as {
      account?: CodexAccount | null;
      requiresOpenaiAuth?: boolean;
    } | null;
    return {
      account: result?.account ?? null,
      requiresOpenaiAuth: result?.requiresOpenaiAuth === true,
    };
  }

  /** Read the official CLI's account-wide usage surface without creating a turn. */
  async usage(): Promise<CodexAccountUsage> {
    return (await this.request('account/usage/read', {})) as CodexAccountUsage;
  }

  /** Read the official CLI's live quota/credit snapshot without spending a credit. */
  async rateLimits(): Promise<CodexRateLimits> {
    return (await this.request('account/rateLimits/read', {})) as CodexRateLimits;
  }

  async startChatgptLogin(): Promise<{ loginId: string; authUrl: string }> {
    const result = (await this.request('account/login/start', {
      type: 'chatgpt',
      useHostedLoginSuccessPage: true,
      appBrand: 'chatgpt',
    })) as {
      type?: string;
      loginId?: string;
      authUrl?: string;
    } | null;
    if (
      result?.type !== 'chatgpt' ||
      typeof result.loginId !== 'string' ||
      typeof result.authUrl !== 'string'
    ) {
      throw new Error('Codex did not return a ChatGPT sign-in URL');
    }
    return { loginId: result.loginId, authUrl: result.authUrl };
  }

  /** Start the official device-code flow. The UI owns displaying its code and URL. */
  async startChatgptDeviceCodeLogin(): Promise<{
    loginId: string;
    verificationUrl: string;
    userCode: string;
  }> {
    const result = (await this.request('account/login/start', {
      type: 'chatgptDeviceCode',
    })) as {
      type?: string;
      loginId?: string;
      verificationUrl?: string;
      userCode?: string;
    } | null;
    if (
      result?.type !== 'chatgptDeviceCode' ||
      typeof result.loginId !== 'string' ||
      typeof result.verificationUrl !== 'string' ||
      typeof result.userCode !== 'string'
    ) {
      throw new Error('Codex did not return a ChatGPT device code');
    }
    return {
      loginId: result.loginId,
      verificationUrl: result.verificationUrl,
      userCode: result.userCode,
    };
  }

  /** Wait for the app-server notification that closes a specific login attempt. */
  async waitForLoginCompletion(loginId: string, timeoutMs = 15 * 60_000): Promise<LoginCompletion> {
    await this.start();
    this.loginWaiters++;
    this.clearIdleShutdown();
    return await new Promise<LoginCompletion>((resolve, reject) => {
      const finish = (completion?: LoginCompletion, error?: Error) => {
        clearTimeout(timeout);
        this.notifications.off('account/login/completed', onCompletion);
        this.loginWaiterFailures.delete(onFailure);
        this.loginWaiters = Math.max(0, this.loginWaiters - 1);
        this.scheduleIdleShutdown();
        if (error) reject(error);
        else resolve(completion!);
      };
      const onFailure = (error: Error) => finish(undefined, error);
      const onCompletion = (params: unknown) => {
        const completion = params as Partial<LoginCompletion> | null;
        if (completion?.loginId !== loginId) return;
        finish({
          loginId,
          success: completion.success === true,
          error: typeof completion.error === 'string' ? completion.error : null,
        });
      };
      const timeout = setTimeout(() => {
        finish(undefined, new Error('ChatGPT sign-in timed out before it was completed'));
      }, timeoutMs);
      timeout.unref?.();
      this.notifications.on('account/login/completed', onCompletion);
      this.loginWaiterFailures.add(onFailure);
    });
  }

  async logout(): Promise<void> {
    await this.request('account/logout', {});
  }

  close(): Promise<void> {
    const child = this.child;
    if (this.options.inference) this.inferenceClosed = true;
    this.fail(new Error('Codex app-server was closed'));
    if (child) this.stopChild(child);
    return this.shutdown ?? Promise.resolve();
  }

  async listModels(): Promise<CodexAppServerModel[]> {
    const models: CodexAppServerModel[] = [];
    const seen = new Set<string>();
    const deadline = Date.now() + (this.options.discovery?.timeoutMs ?? 30_000);
    await this.start();
    let cursor: string | undefined;
    do {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('Codex CLI model discovery timed out');
      const result = (await this.request(
        'model/list',
        {
          limit: 100,
          includeHidden: false,
          ...(cursor ? { cursor } : {}),
        },
        remaining,
      )) as { data?: CodexAppServerModel[]; nextCursor?: unknown } | null;
      if (!Array.isArray(result?.data))
        throw new Error('Codex CLI returned an invalid model catalog');
      for (const model of result.data) if (model && !model.hidden) models.push(model);
      const next = result.nextCursor;
      if (next == null || next === '') break;
      if (typeof next !== 'string' || seen.has(next) || seen.size >= 99)
        throw new Error('Codex CLI returned an invalid model catalog cursor');
      seen.add(next);
      cursor = next;
    } while (cursor);
    return models;
  }

  start(): Promise<CodexAppServerInfo> {
    if (this.inferenceClosed)
      return Promise.reject(new Error('Codex inference connection is closed'));
    if (this.started) return this.started;
    const startup = this.startChild().catch((error: unknown) => {
      if (this.started === startup) void this.close();
      throw error;
    });
    this.started = startup;
    return startup;
  }

  private async startChild(): Promise<CodexAppServerInfo> {
    const binary = this.binaryOverride ?? whichBinary('codex');
    if (!binary) throw new Error('Codex CLI (codex) was not found on PATH');
    const codexHome = this.codexHome;
    const inference = this.options.inference;
    const discovery = this.options.discovery;
    if (!discovery) ensureManagedCliDirectory(codexHome, { root: dirname(codexHome) });
    const child = (inference?.spawnChild ?? discovery?.spawnChild ?? spawn)(
      binary,
      ['app-server', '--stdio'],
      {
        cwd: inference?.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        env:
          inference?.env ??
          discovery?.env ??
          buildProviderCliEnv('codex', { CODEX_HOME: codexHome }),
        // The app-server can spawn MCP processes and native tools.
        detached: isUnix(),
      },
    );
    this.child = child;
    let stderrBytes = 0;
    const decoder = new StringDecoder('utf8');
    child.stderr.on(
      'data',
      laneWrap('codex.app-server-stderr', (chunk: Buffer) => {
        if (this.child !== child) return;
        stderrBytes += chunk.byteLength;
        inference?.onStderr(chunk);
      }),
    );
    child.stdout.on(
      'data',
      laneWrap('codex.app-server-stdout', (chunk: Buffer) => {
        if (this.child === child) this.consume(decoder.write(chunk));
      }),
    );
    const processFailed = laneWrap('codex.app-server-close', (error: Error) => {
      if (this.child === child) {
        if (inference) this.inferenceClosed = true;
        this.fail(error);
        this.stopChild(child);
      }
    });
    child.once('error', processFailed);
    child.stdin.on('error', processFailed);
    child.once(
      'close',
      laneWrap('codex.app-server-close', (code: number | null) => {
        serverLog.debug(
          { provider: 'codex', source: 'app-server', exitCode: code, stderrBytes },
          'Codex app-server exited',
        );
        processFailed(new Error(`Codex app-server exited with status ${code}`));
      }),
    );
    const info = await this.request(
      'initialize',
      {
        clientInfo: { name: 'Koryphaios', version: '1.0' },
        capabilities: null,
      },
      inference ? 10_000 : discovery?.timeoutMs,
    );
    if (this.child !== child) throw new Error('Codex app-server closed during initialization');
    this.notify('initialized', {});
    this.initialized = this.child === child;
    return (info ?? {}) as CodexAppServerInfo;
  }

  async request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 30_000,
    // Observe a receipt in JSONL wire order. Promise callbacks run only
    // after all following notifications in the same stdout chunk.
    onResult?: (result: unknown) => void,
  ): Promise<unknown> {
    if (method !== 'initialize' && !this.initialized) await this.start();
    const child = this.child;
    if (!child?.stdin.writable) throw new Error('Codex app-server is unavailable');
    const id = this.nextId++;
    return await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pending.delete(id);
        this.scheduleIdleShutdown();
        reject(new Error(`Codex app-server timed out while handling ${method}`));
      }, timeoutMs);
      timeout.unref?.();
      this.pending.set(id, {
        resolve: (result) => {
          this.scheduleIdleShutdown();
          resolve(result);
          if (onResult) laneWrap('codex.app-server-receipt', onResult)(result);
        },
        reject: (error) => {
          this.scheduleIdleShutdown();
          reject(error);
        },
        timeout,
      });
      this.clearIdleShutdown();
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      } catch {
        // A Codex process can disappear between the writable check and the
        // write. Resolve that race as a transport failure rather than leaving
        // an RPC pending until the 30-second timeout.
        void this.close();
      }
    });
  }

  private clearIdleShutdown(): void {
    if (this.idleShutdown) clearTimeout(this.idleShutdown);
    this.idleShutdown = null;
  }

  private scheduleIdleShutdown(): void {
    if (this.options.inference || !this.child || this.pending.size > 0 || this.loginWaiters > 0)
      return;
    this.clearIdleShutdown();
    this.idleShutdown = setTimeout(
      laneWrap('codex.app-server-idle', () => {
        void this.close();
      }),
      IDLE_SHUTDOWN_MS,
    );
    this.idleShutdown.unref?.();
  }

  private notify(method: string, params: Record<string, unknown>): void {
    try {
      this.child?.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    } catch {
      void this.close();
    }
  }

  private consume(chunk: string): void {
    let remainder = chunk;
    while (remainder) {
      const newline = remainder.indexOf('\n');
      const segment = newline === -1 ? remainder : remainder.slice(0, newline);
      const segmentBytes = Buffer.byteLength(segment);
      const frameBytes = this.bufferBytes + segmentBytes;
      if (frameBytes > MAX_JSONL_FRAME_BYTES) {
        this.failProtocolFrame(frameBytes);
        return;
      }

      this.buffer += segment;
      this.bufferBytes = frameBytes;
      if (newline === -1) return;

      const line = this.buffer;
      this.buffer = '';
      this.bufferBytes = 0;
      remainder = remainder.slice(newline + 1);
      this.consumeLine(line);
      if (!this.child) return;
    }
  }

  private consumeLine(line: string): void {
    if (!line.trim()) return;
    let message: JsonRpcResponse;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
      message = parsed as JsonRpcResponse;
    } catch {
      if (this.options.inference) this.failProtocolFrame(Buffer.byteLength(line));
      serverLog.debug(
        { provider: 'codex', source: 'app-server', bytes: Buffer.byteLength(line) },
        'Codex app-server: non-protocol JSONL line skipped',
      );
      return;
    }
    if (typeof message.method === 'string') {
      if (typeof message.id === 'number' || typeof message.id === 'string') {
        this.respondToServerRequest(message.id, message.method);
      } else {
        // JSON-RPC uses 'error' as an ordinary notification. EventEmitter
        // reserves that name and throws if an error listener is absent.
        if (this.notifications.listenerCount(message.method) > 0)
          this.notifications.emit(message.method, message.params);
        const emittedAtMs = message.emittedAtMs;
        this.options.inference?.onNotification(
          message.method,
          message.params,
          typeof emittedAtMs === 'number' && Number.isSafeInteger(emittedAtMs) && emittedAtMs > 0
            ? emittedAtMs
            : undefined,
        );
      }
      return;
    }
    if (typeof message.id !== 'number') return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timeout);
    if (message.error) {
      pending.reject(
        new CodexRpcError(
          message.error.code,
          typeof message.error.message === 'string' ? message.error.message.slice(0, 4_000) : '',
        ),
      );
    } else {
      pending.resolve(message.result);
    }
  }

  private respondToServerRequest(id: number | string, method: string): void {
    // Kory's own approval and questions are handled by its bridge. The native
    // Codex process has no authority to approve commands or file changes.
    const response =
      method === 'item/commandExecution/requestApproval' ||
      method === 'item/fileChange/requestApproval'
        ? { result: { decision: 'decline' } }
        : { error: { code: -32601, message: 'Server request is not supported' } };
    try {
      this.child?.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...response })}\n`);
    } catch {
      void this.close();
    }
  }

  private failProtocolFrame(bytes: number): void {
    serverLog.warn(
      {
        provider: 'codex',
        source: 'app-server',
        category: 'invalid-protocol-frame',
        bytes,
        limitBytes: MAX_JSONL_FRAME_BYTES,
      },
      'Codex app-server exceeded its JSONL frame limit',
    );
    const child = this.child;
    if (this.options.inference) this.inferenceClosed = true;
    if (child) this.stopChild(child);
    this.fail(new Error('Codex app-server closed an invalid protocol stream'));
  }

  private stopChild(child: ChildProcessWithoutNullStreams): void {
    this.shutdown = terminateChildProcess(child, {
      label: 'codex',
      ...(this.options.inference || this.options.discovery
        ? { graceMs: 150, reapTimeoutMs: 350 }
        : {}),
    });
  }

  private fail(error: Error): void {
    const wasActive = this.child !== null;
    this.clearIdleShutdown();
    this.child = null;
    this.started = null;
    this.initialized = false;
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const request of pending) {
      clearTimeout(request.timeout);
      request.reject(error);
    }
    const loginWaiterFailures = [...this.loginWaiterFailures];
    this.loginWaiterFailures.clear();
    for (const rejectLogin of loginWaiterFailures) rejectLogin(error);
    this.buffer = '';
    this.bufferBytes = 0;
    if (wasActive) this.options.inference?.onFailure(error);
  }
}

export const CODEX_APP_SERVER_MAX_FRAME_BYTES_FOR_TESTING = MAX_JSONL_FRAME_BYTES;

let managedServer: CodexAppServer | null = null;
const managedServersByHome = new Map<string, CodexAppServer>();

export function getManagedCodexAppServer(codexHome?: string): CodexAppServer {
  if (!codexHome) {
    managedServer ??= new CodexAppServer();
    return managedServer;
  }
  let server = managedServersByHome.get(codexHome);
  if (!server) {
    server = new CodexAppServer(codexHome);
    managedServersByHome.set(codexHome, server);
  }
  return server;
}
