// Generic ACP client: newline-delimited JSON-RPC 2.0 over a child process's stdio.
//
//   initialize                 -> { protocolVersion, agentCapabilities, authMethods }
//   session/new                -> { sessionId, configOptions }
//   session/set_config_option  -> { configOptions }     (model / effort / mode)
//   session/prompt             -> streaming session/update notifications, then a response
//   session/cancel             -> (notification) cancel the active turn
//   session/close              -> dispose the session
//   session/request_permission -> (agent→client request) answered by the permission profile
//
// This is transport only. It never reads credentials or configuration; the
// spawned agent resolves its own login. Provider adapters (opencode, acp:<id>)
// consume it and map events onto Koryphaios ProviderEvents.

import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { laneWrap } from '../../runtime/lanes';
import { providerLog } from '../../logger';
import { safeProviderDiagnostic, safeProviderFailureMessage } from '../provider-diagnostics';
import {
  decideAcpPermission,
  isRecord,
  mapSessionUpdate,
  pickAcpPermissionOption,
  type AcpConfigOption,
  type AcpInitializeResult,
  type AcpNewSessionResult,
  type AcpPermissionDecision,
  type AcpPermissionProfile,
  type AcpPermissionRequest,
  type AcpPromptBlock,
  type AcpPromptResult,
  type AcpSessionEvent,
  type AcpStdioMcpServer,
  type AcpSystemPrompt,
} from './protocol';
import { appendBoundedProviderFrames } from '../bounded-provider-stream';
import { terminateChildProcess } from '../terminate-child';
import { isUnix } from '../../runtime/platform';
import { readHermesAcpInventory, type HermesInventoryScope } from './hermes-model-inventory';

export interface AcpClientOptions {
  /** Executable to spawn (the agent itself, or the OS sandbox wrapper). */
  command: string;
  /** Arguments for the executable, e.g. ['acp']. */
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Process seam: defaults to node's spawn; tests may inject a transcript process. */
  spawnChild?: typeof spawn;
  /** Key used in diagnostics and logs (e.g. 'opencode' or 'acp:my-agent'). */
  providerName?: string;
  /** Human label used in error messages (e.g. 'OpenCode'). */
  label?: string;
  /** Permission profile applied to session/request_permission. Default bridge-only. */
  permissionProfile?: AcpPermissionProfile;
  /** Client info sent in `initialize`. */
  clientInfo?: { name: string; version: string };
  /** Per-request timeout for non-turn requests. */
  requestTimeoutMs?: number;
  /** Observability/lifecycle seam invoked immediately after spawn. */
  onChildSpawn?: (child: ChildProcess) => void;
  /** Optional host-owned scope; no automatic discovery or new session is started. */
  hermesInventory?: { scope: HermesInventoryScope; readCurrent: () => HermesInventoryScope | undefined };
}

type PendingRequest = {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timeout?: NodeJS.Timeout;
};

const REQUEST_TIMEOUT_MS = 30_000;

type ConfigSelection = { id: string; value: string };

export class AcpClient {
  private child: ChildProcess | null = null;
  private pending = new Map<string, PendingRequest>();
  private buffer = '';
  private stderr = '';
  private initialized = false;
  private promptHandler: ((event: AcpSessionEvent) => void) | null = null;
  private lastSessionId: string | null = null;
  private promptSessionId: string | null = null;
  private readonly command: string;
  private readonly args: string[];
  private readonly cwd: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly spawnChild: typeof spawn;
  private readonly providerName: string;
  private readonly label: string;
  private readonly permissionProfile: AcpPermissionProfile;
  private readonly clientInfo: { name: string; version: string };
  private readonly requestTimeoutMs: number;
  private readonly onChildSpawn?: (child: ChildProcess) => void;
  private readonly hermesInventory?: { scope: HermesInventoryScope; readCurrent: () => HermesInventoryScope | undefined };

  constructor(opts: AcpClientOptions) {
    this.command = opts.command;
    this.args = opts.args;
    this.cwd = opts.cwd;
    this.env = opts.env;
    this.spawnChild = opts.spawnChild ?? spawn;
    this.providerName = opts.providerName ?? 'acp';
    this.label = opts.label ?? 'ACP';
    this.permissionProfile = opts.permissionProfile ?? 'bridge-only';
    this.clientInfo = opts.clientInfo ?? { name: 'koryphaios', version: '1.0.0' };
    this.requestTimeoutMs = opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
    this.onChildSpawn = opts.onChildSpawn;
    if (opts.hermesInventory) this.hermesInventory = {
      scope: Object.freeze({ provider: opts.hermesInventory.scope.provider,
        accountId: opts.hermesInventory.scope.accountId, profileIdentity: opts.hermesInventory.scope.profileIdentity,
        generation: opts.hermesInventory.scope.generation }), readCurrent: opts.hermesInventory.readCurrent,
    };
  }

  /** Spawn the ACP server and perform the protocol handshake. */
  async connect(): Promise<AcpInitializeResult> {
    this.child = this.spawnChild(this.command, this.args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      // POSIX process-group leader so terminateChildProcess's negative-pid
      // signal reaches the agent's MCP/tool subprocesses too. No detached
      // mode on Windows.
      detached: isUnix(),
    });
    this.onChildSpawn?.(this.child);
    // Writes to a child that exited (or never started) emit EPIPE on stdin.
    this.child.stdin?.on('error', () => undefined);
    this.child.stdout?.setEncoding('utf8');
    this.child.stdout?.on(
      'data',
      laneWrap('acp-stdout', (chunk: string) => {
        try {
          this.onStdout(chunk);
        } catch {
          this.rejectAllPending(new Error(`${this.label} ACP could not process a response`));
        }
      }),
    );
    this.child.stderr?.on(
      'data',
      laneWrap('acp-stderr', (chunk: Buffer) => {
        this.stderr = appendDiagnostic(this.stderr, chunk);
      }),
    );
    this.child.on(
      'exit',
      laneWrap('acp-exit', () => {
        this.rejectAllPending(
          new Error(this.diagnostic('acp process exited before the turn completed')),
        );
      }),
    );
    // A missing or non-executable binary emits 'error' (not 'exit'). Without a
    // listener that event would throw on the backend's event loop.
    this.child.on(
      'error',
      laneWrap('acp-error', (err: NodeJS.ErrnoException) => {
        const reason = err.code === 'ENOENT' ? 'command not found' : 'process failed to start';
        this.child = null;
        this.rejectAllPending(new Error(`${this.label} ACP ${reason}`));
      }),
    );

    const result = (await this.sendRequest('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: this.clientInfo,
    })) as AcpInitializeResult;
    this.initialized = true;
    return result;
  }

  /** Create a session. Returns the ACP session id and its config options. */
  async newSession(opts: {
    cwd: string;
    mcpServers?: AcpStdioMcpServer[];
    systemPrompt?: AcpSystemPrompt;
  }): Promise<AcpNewSessionResult> {
    this.assertConnected();
    const result = (await this.sendRequest('session/new', {
      cwd: opts.cwd,
      mcpServers: (opts.mcpServers ?? []).map((server) => ({
        name: server.name,
        command: server.command,
        args: server.args ?? [],
        env: Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value })),
      })),
      // ACP requires clients to omit systemPrompt unless the agent advertised
      // the capability; callers make that capability decision before passing it.
      ...(opts.systemPrompt ? { systemPrompt: opts.systemPrompt } : {}),
    })) as AcpNewSessionResult;
    if (!result?.sessionId) {
      throw new Error(`${this.label} ACP: session/new did not return a sessionId`);
    }
    this.lastSessionId = result.sessionId;
    // The native response's legacy models field is not passed through raw or
    // promoted to configOptions. Only an opt-in still-current scope can read it.
    let reportedHermesInventory;
    if (this.hermesInventory) {
      try { reportedHermesInventory = readHermesAcpInventory(
        result, this.hermesInventory.scope, this.hermesInventory.readCurrent(),
      ); } catch { /* no stale evidence or provider details */ }
    }
    return { sessionId: result.sessionId, configOptions: result.configOptions ?? [],
      ...(reportedHermesInventory ? { reportedHermesInventory } : {}) };
  }

  /** Set a session config option (model, effort, mode). Returns the updated options. */
  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<AcpConfigOption[]> {
    this.assertConnected();
    const result = (await this.sendRequest('session/set_config_option', {
      sessionId,
      configId,
      value,
    })) as { configOptions?: AcpConfigOption[] };
    return result?.configOptions ?? [];
  }

  /** Some agents return no updated options. When they do, check the selected
   *  model after every change since switching mode or effort can reset it. */
  async configureSession(
    sessionId: string,
    model: ConfigSelection | undefined,
    options: ConfigSelection[],
    requireExactModelEcho = false,
  ): Promise<void> {
    for (const { id, value } of model ? [model, ...options] : options) {
      const updated = await this.setConfigOption(sessionId, id, value);
      if (!model) continue;
      const current = updated.find((option) => option.id === model.id)?.currentValue;
      if (requireExactModelEcho && current !== model.value) {
        throw new Error('The CLI did not confirm the exact selected model.');
      }
      if (typeof current === 'string' && current.trim() && current !== model.value) {
        throw new Error('The CLI selected a different model. Refresh models and retry.');
      }
    }
  }

  /**
   * Send one user prompt and stream its events. Resolves with the turn's stop
   * reason and usage. Notifications are delivered to `onEvent` until the turn
   * settles.
   */
  async prompt(
    sessionId: string,
    blocks: AcpPromptBlock[],
    onEvent: (event: AcpSessionEvent) => void,
  ): Promise<AcpPromptResult> {
    this.assertConnected();
    if (this.promptHandler) {
      throw new Error(`${this.label} ACP: a prompt turn is already in flight on this client`);
    }
    this.promptSessionId = sessionId;
    this.promptHandler = onEvent;
    try {
      // No fixed RPC timeout: a turn can legitimately run for minutes. The caller
      // bounds the turn and aborts it; the janitor only rejects when the transport dies.
      const result = (await this.sendRequest(
        'session/prompt',
        { sessionId, prompt: blocks },
        0,
      )) as AcpPromptResult;
      return result ?? {};
    } finally {
      this.promptSessionId = null;
      this.promptHandler = null;
    }
  }

  /** Ask the agent to cancel the active turn (best effort). */
  cancel(sessionId: string): void {
    if (this.promptSessionId === sessionId) this.promptSessionId = null;
    this.child?.stdin?.write(
      `${JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })}\n`,
    );
  }

  /** Dispose the session (best effort) and shut the child down. */
  async disconnect(): Promise<void> {
    this.promptSessionId = null;
    if (this.child && this.initialized) {
      try {
        if (this.lastSessionId) {
          await Promise.race([
            this.sendRequest('session/close', { sessionId: this.lastSessionId }),
            new Promise((resolve) => setTimeout(resolve, 2_000)),
          ]);
        }
      } catch {
        /* best effort */
      }
    }
    this.child?.stdin?.end();
    // SIGTERM → grace → SIGKILL, process-group first; fire-and-forget so a
    // SIGTERM-resistant agent cannot linger past disconnect().
    if (this.child) void terminateChildProcess(this.child, { label: this.providerName });
    this.child = null;
    this.initialized = false;
    this.rejectAllPending(new Error(`${this.label} ACP client disconnected`));
  }

  // ─── Internals ─────────────────────────────────────────────────────────────

  private assertConnected(): void {
    if (!this.child?.stdin?.writable) {
      throw new Error(`${this.label} ACP process is not connected`);
    }
  }

  private sendRequest(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs: number = this.requestTimeoutMs,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.child?.stdin?.writable) {
        reject(new Error(`${this.label} ACP process is not connected`));
        return;
      }
      const id = randomUUID();
      const req = { jsonrpc: '2.0' as const, id, method, params };
      const timeout =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(
                new Error(`${this.label} ACP request ${method} timed out after ${timeoutMs}ms`),
              );
            }, timeoutMs)
          : undefined;
      this.pending.set(id, { resolve, reject, timeout });
      this.child.stdin.write(`${JSON.stringify(req)}\n`);
    });
  }

  private sendResponse(id: string | number, result: unknown): void {
    this.child?.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
  }

  private onStdout(chunk: string): void {
    let bounded: { frames: string[]; remainder: string };
    try {
      bounded = appendBoundedProviderFrames(this.buffer, chunk);
    } catch {
      // A newline-free flood or a single oversized frame must not grow the
      // retained buffer without bound. A lost response would otherwise
      // leave an in-flight permission request or the whole prompt waiting.
      providerLog.debug(
        { provider: this.providerName },
        `${this.providerName} acp: stream frame exceeded the structural limit`,
      );
      this.buffer = '';
      this.rejectAllPending(new Error(`${this.label} ACP response exceeded the frame limit`));
      return;
    }
    this.buffer = bounded.remainder;
    for (const rawLine of bounded.frames) {
      const line = rawLine.trim();
      if (!line) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        providerLog.debug(
          safeProviderDiagnostic(this.providerName, 'stdout', line),
          `${this.providerName} acp: skipping non-JSON stdout line`,
        );
        continue;
      }
      if (isRecord(msg)) this.handleMessage(msg);
    }
  }

  private handleMessage(msg: Record<string, unknown>): void {
    // JSON-RPC responses must echo the request ID including its type. Junie
    // sends numeric permission IDs and waits indefinitely for a numeric reply.
    const id = typeof msg.id === 'string' || typeof msg.id === 'number' ? msg.id : null;
    const method = typeof msg.method === 'string' ? msg.method : null;

    // Response to one of our requests.
    if (method === null && typeof id === 'string' && this.pending.has(id)) {
      const pending = this.pending.get(id)!;
      this.pending.delete(id);
      clearTimeout(pending.timeout);
      const error = msg.error as { message?: string } | undefined;
      if (error) {
        pending.reject(new Error(error.message ?? `${this.label} ACP request failed: ${id}`));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Agent→client request (permission prompt). Never block the turn on it.
    if (id !== null && method === 'session/request_permission') {
      const raw = msg.params;
      if (
        !this.promptSessionId ||
        !isRecord(raw) ||
        raw.sessionId !== this.promptSessionId ||
        !isRecord(raw.toolCall) ||
        (raw.toolCall.kind !== undefined && typeof raw.toolCall.kind !== 'string') ||
        !Array.isArray(raw.options) ||
        raw.options.some(
          (option) =>
            !isRecord(option) ||
            typeof option.optionId !== 'string' ||
            !option.optionId ||
            (option.kind !== undefined && typeof option.kind !== 'string'),
        )
      ) {
        this.sendResponse(id, { outcome: { outcome: 'cancelled' } });
        return;
      }
      const params = raw as unknown as AcpPermissionRequest;
      const decision: AcpPermissionDecision = decideAcpPermission(params, this.permissionProfile);
      const picked = pickAcpPermissionOption(decision, params.options);
      providerLog.info(
        {
          kind: params.toolCall?.kind,
          title: params.toolCall?.title ?? params.toolCall?.name,
          decision: decision.action,
          profile: this.permissionProfile,
        },
        `${this.providerName} acp: answered session/request_permission`,
      );
      this.sendResponse(
        id,
        picked.cancelled
          ? { outcome: { outcome: 'cancelled' } }
          : { outcome: { outcome: 'selected', optionId: picked.optionId } },
      );
      return;
    }

    // An unimplemented client capability is still an RPC request. Leaving it
    // unanswered can park a provider for the entire model inactivity budget.
    if (method !== null && id !== null) {
      const error = { code: -32601, message: 'Method not found' };
      this.child?.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, error })}\n`);
      return;
    }

    if (method === 'session/update') {
      const params = msg.params;
      const handler = this.promptHandler;
      if (
        !handler ||
        !this.promptSessionId ||
        !isRecord(params) ||
        params.sessionId !== this.promptSessionId ||
        !isRecord(params.update)
      )
        return;
      const event = mapSessionUpdate(params.update);
      if (event) handler(event);
      return;
    }

    if (method && id === null) {
      providerLog.debug({ method }, `${this.providerName} acp: ignoring unsupported notification`);
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timeout);
      pending.reject(err);
    }
    this.pending.clear();
  }

  private diagnostic(fallback: string): string {
    return safeProviderFailureMessage(
      this.providerName,
      safeProviderDiagnostic(this.providerName, 'stderr', this.stderr || fallback),
    );
  }
}

function appendDiagnostic(buffer: string, chunk: Buffer): string {
  const next = buffer + chunk.toString();
  return next.length > 16_000 ? next.slice(-16_000) : next;
}
