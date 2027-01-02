// WorkBuddy daemon control plane.
//
// This launches WorkBuddy's own daemon-app-server entry with the desktop app's
// Electron binary in Node mode. No BrowserWindow, renderer, or Electron app
// process is created: the daemon is a pure backend process. Kory supplies the
// same credential-protection bootstrap the desktop main process normally
// supplies, then invokes the daemon's wb:conversations host methods directly.

import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { workBuddyToolTracker } from './workbuddy-tool-events';
import { buildProviderCliEnv } from './cli-environment';
import { terminateChildProcess } from './terminate-child';
import { createHash, createDecipheriv, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { providerLog } from '../logger';
import type { WorkBuddyDesktopRuntimePaths } from './workbuddy-desktop-runtime';
import type { ProviderEvent } from './types';

const DAEMON_ENTRY = join('app.asar', 'main', 'daemon-app-server-entry.js');
const BOOTSTRAP_CHANNEL = 'daemon:credential-protection-bootstrap';
const CALL_TIMEOUT_MS = 30_000;
const EVENT_WAIT_MS = 500;

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

type DaemonEvent = {
  event?: string;
  payload?: Record<string, unknown>;
};

function encodeLengthPrefixed(value: string): Buffer {
  const body = Buffer.from(value, 'utf8');
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32BE(body.length, 0);
  return Buffer.concat([length, body]);
}

function keyblobAad(keyId: string, suite: number): Buffer {
  // sym-v1 whole-file AAD used by WorkBuddy's static-v1 keyblob slot.
  return Buffer.concat([
    Buffer.from('WB-AAD\0', 'ascii'),
    Buffer.from([1]),
    encodeLengthPrefixed('WBEF1'),
    encodeLengthPrefixed('sym-v1'),
    (() => {
      const value = Buffer.allocUnsafe(4);
      value.writeUInt32BE(suite, 0);
      return value;
    })(),
    encodeLengthPrefixed(keyId),
    Buffer.from([1]), // file framing
    Buffer.from([0]), // no sequence
    Buffer.from([0]), // no final flag for whole-file framing
  ]);
}

function canonical32(value: unknown, label: string): Buffer {
  if (typeof value !== 'string') throw new Error(`${label} is missing`);
  const decoded = Buffer.from(value, 'base64');
  if (decoded.length !== 32 || decoded.toString('base64') !== value) {
    throw new Error(`${label} is not canonical 32-byte base64`);
  }
  return decoded;
}

function keyIdFor(key: Buffer): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

interface AtRestKey {
  keyId: string;
  key: Buffer;
}

interface DeveloperPublicKey {
  alg: 'RSA-OAEP-256';
  id: string;
  keyDer: Buffer;
}

interface CredentialBootstrap {
  version: 1;
  policy: 'fields';
  symmetricKey: { keyId: string; keyBase64: string };
  userKey: { keyId: string; keyBase64: string };
  developerPublicKey: { alg: 'RSA-OAEP-256'; id: string; keyDerBase64: string };
}

function parseDeveloperPublicKey(value: unknown): DeveloperPublicKey {
  if (typeof value !== 'object' || !value || Array.isArray(value)) {
    throw new Error('WorkBuddy developer public key is missing');
  }
  const input = value as { alg?: unknown; id?: unknown; key?: unknown };
  if (
    input.alg !== 'RSA-OAEP-256' ||
    typeof input.id !== 'string' ||
    typeof input.key !== 'string'
  ) {
    throw new Error('WorkBuddy developer public key shape is invalid');
  }
  const keyDer = Buffer.from(input.key, 'base64');
  if (keyDer.length === 0 || keyDer.toString('base64') !== input.key) {
    throw new Error('WorkBuddy developer public key is not canonical base64');
  }
  const id = createHash('sha256').update(keyDer).digest('hex');
  if (id !== input.id) throw new Error('WorkBuddy developer public key id mismatch');
  return { alg: 'RSA-OAEP-256', id, keyDer };
}

const NON_SUCCESS_TERMINAL_STATES = new Set(['error', 'cancelled', 'aborted', 'refusal']);

function buildDaemonBaseEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const base = buildProviderCliEnv('workbuddy-desktop', {
    CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT: undefined,
    CODEBUDDY_API_KEY: undefined,
    ACC_PRODUCT_CONFIG_PATH: undefined,
  });
  for (const key of Object.keys(base)) {
    if (key.startsWith('CODEBUDDY_') || key.startsWith('ACC_PRODUCT_CONFIG_')) {
      delete base[key];
    }
  }
  return { ...base, ...overrides };
}

function readBuildKeyMaterial(electronBin: string): {
  symmetric: AtRestKey;
  developerPublicKey: DeveloperPublicKey;
} {
  // The desktop product deliberately exposes this build-key capability only
  // through its patched Electron binding. We invoke it in Node mode and keep
  // the result in memory; it is never logged or persisted by Kory.
  const raw = execFileSync(
    electronBin,
    [
      '-e',
      'process.stdout.write(process._linkedBinding("electron_browser_workbuddy_storage").loggerGet())',
    ],
    {
      env: buildDaemonBaseEnv({ ELECTRON_RUN_AS_NODE: '1' }),
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
      timeout: 10_000,
    },
  );
  const parsed = JSON.parse(raw) as {
    version?: unknown;
    atRestSecretKey?: unknown;
    atRestDeveloperPublicKey?: unknown;
  };
  if (parsed.version !== 1 || typeof parsed.atRestSecretKey !== 'string') {
    throw new Error('WorkBuddy build-key payload is invalid');
  }
  const symmetricKey = createHash('sha256').update(parsed.atRestSecretKey, 'utf8').digest();
  return {
    symmetric: { key: symmetricKey, keyId: keyIdFor(symmetricKey) },
    developerPublicKey: parseDeveloperPublicKey(parsed.atRestDeveloperPublicKey),
  };
}

function parseEnvelope(wrapped: string): {
  suite: number;
  keyId: string;
  nonce: Buffer;
  authTag: Buffer;
  ciphertext: Buffer;
} {
  const parsed = JSON.parse(Buffer.from(wrapped, 'base64').toString('utf8')) as Record<
    string,
    unknown
  >;
  const suite = Number(parsed.suite);
  const keyId = String(parsed.keyId ?? '');
  if (!Number.isInteger(suite) || !/^[0-9a-f]{16}$/.test(keyId)) {
    throw new Error('WorkBuddy keyblob envelope metadata is invalid');
  }
  return {
    suite,
    keyId,
    nonce: Buffer.from(String(parsed.nonce ?? ''), 'base64'),
    authTag: Buffer.from(String(parsed.authTag ?? ''), 'base64'),
    ciphertext: Buffer.from(String(parsed.ciphertext ?? ''), 'base64'),
  };
}

function unwrapUserKey(configDir: string, protector: AtRestKey): AtRestKey {
  const keyblobPath = join(configDir, 'keyblob');
  const parsed = JSON.parse(readFileSync(keyblobPath, 'utf8')) as {
    version?: unknown;
    keyId?: unknown;
    slots?: Array<{ type?: unknown; protectorKeyId?: unknown; wrapped?: unknown }>;
  };
  if (parsed.version !== 1 || typeof parsed.keyId !== 'string' || !Array.isArray(parsed.slots)) {
    throw new Error('WorkBuddy keyblob is invalid');
  }
  for (const slot of parsed.slots) {
    if (slot.type !== 'static-v1' || typeof slot.wrapped !== 'string') continue;
    if (slot.protectorKeyId !== undefined && slot.protectorKeyId !== protector.keyId) continue;
    try {
      const envelope = parseEnvelope(slot.wrapped);
      if (
        envelope.keyId !== protector.keyId ||
        envelope.nonce.length !== 12 ||
        envelope.authTag.length !== 16
      )
        continue;
      const decipher = createDecipheriv('aes-256-gcm', protector.key, envelope.nonce, {
        authTagLength: 16,
      });
      decipher.setAAD(keyblobAad(envelope.keyId, envelope.suite));
      decipher.setAuthTag(envelope.authTag);
      const key = Buffer.concat([decipher.update(envelope.ciphertext), decipher.final()]);
      if (key.length === 32 && keyIdFor(key) === parsed.keyId) {
        return { key, keyId: parsed.keyId };
      }
      key.fill(0);
    } catch {
      // Try another slot; a corrupt slot is indistinguishable from a missing key.
    }
  }
  throw new Error('WorkBuddy keyblob could not be unwrapped');
}

function loadCredentialBootstrap(runtime: WorkBuddyDesktopRuntimePaths): CredentialBootstrap {
  const build = readBuildKeyMaterial(runtime.electronBin);
  const userKey = unwrapUserKey(runtime.configDir, build.symmetric);
  try {
    return {
      version: 1,
      policy: 'fields',
      symmetricKey: {
        keyId: build.symmetric.keyId,
        keyBase64: build.symmetric.key.toString('base64'),
      },
      userKey: {
        keyId: userKey.keyId,
        keyBase64: userKey.key.toString('base64'),
      },
      developerPublicKey: {
        alg: build.developerPublicKey.alg,
        id: build.developerPublicKey.id,
        keyDerBase64: build.developerPublicKey.keyDer.toString('base64'),
      },
    };
  } finally {
    build.symmetric.key.fill(0);
    userKey.key.fill(0);
    build.developerPublicKey.keyDer.fill(0);
  }
}

function defaultHostResult(channel: string): unknown {
  if (channel.endsWith(':resolveProxy')) return 'DIRECT';
  if (channel.endsWith(':getEffectiveProxyMode')) return 'off';
  if (channel.endsWith(':getKerberosProxyStatus')) return { available: false, enabled: false };
  if (channel.endsWith(':getAutoLaunchEnabled')) return false;
  if (channel.endsWith(':getPickedWorkspaceDirs')) return [];
  if (channel.endsWith(':cookieGet')) return [];
  if (channel.endsWith(':microphonePermission')) return 'granted';
  if (channel.endsWith(':getTuringDeviceToken')) return '';
  return null;
}

function daemonResourcesDir(runtime: WorkBuddyDesktopRuntimePaths): string {
  // cliDir is <resources>/app.asar.unpacked/cli on every supported layout.
  return dirname(dirname(runtime.cliDir));
}

class WorkBuddyDaemonClient {
  private readonly child: ChildProcess;
  private readonly pending = new Map<string, PendingCall>();
  private readonly listeners = new Set<(event: DaemonEvent) => void>();
  private stdoutBuffer = '';
  private readyResolve!: () => void;
  private readyReject!: (error: Error) => void;
  private readonly readyPromise: Promise<void>;
  private exited = false;

  constructor(private readonly runtime: WorkBuddyDesktopRuntimePaths) {
    const resourcesDir = daemonResourcesDir(runtime);
    const requestedInternetEnvironment =
      process.env.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT?.trim() || '';
    const internetEnvironment =
      !requestedInternetEnvironment || requestedInternetEnvironment === 'external'
        ? 'internal'
        : requestedInternetEnvironment;
    const env = buildDaemonBaseEnv({
      ELECTRON_RUN_AS_NODE: '1',
      WORKBUDDY_DAEMON_CATALOG_STDIO: '1',
      CODEBUDDY_CONFIG_DIR: runtime.configDir,
      WORKBUDDY_CONFIG_DIR: runtime.configDir,
      WORKBUDDY_DATA_FOLDER_NAME: '.workbuddy-ai',
      WORKBUDDY_IS_PACKAGED: '1',
      WORKBUDDY_APP_NAME: 'WorkBuddy',
      WORKBUDDY_APP_VERSION: runtime.version ?? '5.11.7',
      WORKBUDDY_APPLICATION_NAME: 'workbuddy-ai',
      WORKBUDDY_AT_REST_ENCRYPTION: 'fields',
      WORKBUDDY_FS_PROTECTION_ROLE: 'daemon',
      WORKBUDDY_USER_DATA_DIR: join(runtime.configDir, 'app'),
      WORKBUDDY_RESOURCES_PATH: resourcesDir,
      WORKBUDDY_APP_PATH: join(resourcesDir, 'app.asar'),
      CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT: internetEnvironment,
      WORKBUDDY_LOCALE: process.env.WORKBUDDY_LOCALE ?? 'en-US',
      WORKBUDDY_MENU_LOCALE: process.env.WORKBUDDY_MENU_LOCALE ?? 'en-US',
    });
    // Load credential bootstrap before spawning so bootstrap failures never
    // leak an orphaned daemon child process.
    const bootstrap = loadCredentialBootstrap(runtime);
    this.readyPromise = new Promise<void>((resolveReady, rejectReady) => {
      this.readyResolve = resolveReady;
      this.readyReject = rejectReady;
    });
    this.child = spawn(
      runtime.electronBin,
      ['--disable-warning=ExperimentalWarning', join(resourcesDir, DAEMON_ENTRY), '--stdio'],
      {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    this.child.stderr?.on('data', (data: Buffer) => {
      const text = data.toString('utf8').trim();
      if (text) providerLog.debug({ text: text.slice(0, 1000) }, 'WorkBuddy daemon stderr');
    });
    this.child.stdout?.on('data', (data: Buffer) => this.acceptStdout(data));
    this.child.once('error', (error) => this.failAll(error));
    this.child.once('exit', (code, signal) => {
      this.exited = true;
      this.failAll(
        new Error(`WorkBuddy daemon exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`),
      );
    });

    void this.invoke(BOOTSTRAP_CHANNEL, [bootstrap], 10_000).then(
      () => providerLog.debug('WorkBuddy daemon credential bootstrap acknowledged'),
      (error) =>
        providerLog.warn(
          { error: error instanceof Error ? error.message : String(error) },
          'WorkBuddy daemon credential bootstrap was not acknowledged',
        ),
    );
  }

  private acceptStdout(data: Buffer): void {
    this.stdoutBuffer += data.toString('utf8');
    for (;;) {
      const newline = this.stdoutBuffer.indexOf('\n');
      if (newline < 0) return;
      const line = this.stdoutBuffer.slice(0, newline);
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      this.acceptLine(line);
    }
  }

  private acceptLine(line: string): void {
    if (!line.trim()) return;
    let frame: DaemonRecord;
    try {
      const separator = line.indexOf('\x1f');
      if (separator >= 0) {
        frame = JSON.parse(line.slice(0, separator));
        frame.result = JSON.parse(line.slice(separator + 1));
      } else {
        frame = JSON.parse(line);
      }
    } catch {
      return;
    }
    if (frame?.type === 'ready') {
      this.readyResolve();
      return;
    }
    if (frame?.type === 'rpc-request') {
      this.send({
        type: 'rpc-response',
        id: frame.id,
        channel: frame.channel,
        result: defaultHostResult(String(frame.channel ?? '')),
      });
      return;
    }
    if (frame?.type === 'rpc-response' || frame?.type === 'rpc-error') {
      const id = String(frame.id ?? '');
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      if (frame.type === 'rpc-error') {
        pending.reject(
          new Error(String(asDaemonRecord(frame.error).message ?? 'WorkBuddy daemon RPC failed')),
        );
      } else {
        pending.resolve(frame.result);
      }
      return;
    }
    if (frame?.type === 'rpc-event') {
      const event = frame.result as DaemonEvent;
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch (error) {
          providerLog.warn(
            { error: error instanceof Error ? error.message : String(error) },
            'WorkBuddy daemon event listener failed',
          );
        }
      }
    }
  }

  private send(frame: Record<string, unknown>): void {
    if (this.exited || !this.child.stdin?.writable) return;
    this.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  private failAll(error: Error): void {
    this.readyReject(error);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  async waitReady(timeoutMs = 30_000): Promise<void> {
    await Promise.race([
      this.readyPromise,
      new Promise<void>((_resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('WorkBuddy daemon startup timed out')),
          timeoutMs,
        );
        timer.unref?.();
      }),
    ]);
  }

  invoke(channel: string, args: unknown[], timeoutMs = CALL_TIMEOUT_MS): Promise<unknown> {
    if (this.exited) return Promise.reject(new Error('WorkBuddy daemon is not running'));
    const id = randomUUID();
    const promise = new Promise<unknown>((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id))
          rejectCall(new Error(`WorkBuddy daemon RPC timed out: ${channel}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve: resolveCall, reject: rejectCall, timer });
    });
    this.send({ type: 'rpc-request', id, channel, args });
    return promise;
  }

  async wb(method: string, ...args: unknown[]): Promise<unknown> {
    const value = await this.invoke('wb:invoke', [method, {}, ...args], CALL_TIMEOUT_MS);
    const record = asDaemonRecord(value);
    if (record.__wbError) {
      throw new Error(String(record.message ?? `WorkBuddy method failed: ${method}`));
    }
    return value;
  }

  onEvent(listener: (event: DaemonEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  isAlive(): boolean {
    return !this.exited && this.child.exitCode === null && !this.child.killed;
  }

  kill(): void {
    void terminateChildProcess(this.child, { label: 'workbuddy-daemon' });
  }
}

interface ManagedDaemonClient {
  promise: Promise<WorkBuddyDaemonClient>;
  client?: WorkBuddyDaemonClient;
  lastUsedAt: number;
}

const daemonClients = new Map<string, ManagedDaemonClient>();

function touchDaemonClient(runtime: WorkBuddyDesktopRuntimePaths): void {
  const key = `${runtime.configDir}|${runtime.electronBin}`;
  const entry = daemonClients.get(key);
  if (entry) entry.lastUsedAt = Date.now();
}

export async function ensureWorkBuddyDaemon(
  runtime: WorkBuddyDesktopRuntimePaths,
): Promise<WorkBuddyDaemonClient> {
  const key = `${runtime.configDir}|${runtime.electronBin}`;
  const existing = daemonClients.get(key);
  if (existing) {
    try {
      const client = await existing.promise;
      if (client.isAlive()) {
        existing.lastUsedAt = Date.now();
        return client;
      }
    } catch {
      // Recreate below.
    }
    daemonClients.delete(key);
  }
  const entry: ManagedDaemonClient = {
    promise: Promise.resolve(undefined as unknown as WorkBuddyDaemonClient),
    lastUsedAt: Date.now(),
  };
  const created = (async () => {
    const client = new WorkBuddyDaemonClient(runtime);
    entry.client = client;
    await client.waitReady();
    entry.lastUsedAt = Date.now();
    return client;
  })();
  entry.promise = created;
  daemonClients.set(key, entry);
  try {
    return await created;
  } catch (error) {
    daemonClients.delete(key);
    throw error;
  }
}

export function reapIdleWorkBuddyDaemons(idleMs: number): void {
  const now = Date.now();
  for (const [key, entry] of daemonClients) {
    if (now - entry.lastUsedAt > idleMs) {
      entry.client?.kill();
      daemonClients.delete(key);
    }
  }
}

export function shutdownWorkBuddyDaemons(): void {
  for (const entry of daemonClients.values()) {
    entry.client?.kill();
  }
  daemonClients.clear();
}

class EventQueue {
  private readonly events: DaemonEvent[] = [];
  private waiting: (() => void) | null = null;

  push(event: DaemonEvent): void {
    this.events.push(event);
    const waiting = this.waiting;
    this.waiting = null;
    waiting?.();
  }

  async next(timeoutMs = EVENT_WAIT_MS): Promise<DaemonEvent | null> {
    const event = this.events.shift();
    if (event) return event;
    await new Promise<void>((resolveWait) => {
      const timer = setTimeout(resolveWait, timeoutMs);
      timer.unref?.();
      this.waiting = () => {
        clearTimeout(timer);
        resolveWait();
      };
    });
    return this.events.shift() ?? null;
  }
}

function eventConversationId(event: DaemonEvent): string {
  return String(event.payload?.conversationId ?? '');
}

function updateChunks(event: DaemonEvent): Array<Record<string, unknown>> {
  const payload = event.payload ?? {};
  if (Array.isArray(payload.updates)) {
    return payload.updates
      .map((update) =>
        update && typeof update === 'object'
          ? (update as Record<string, unknown>).chunk
          : undefined,
      )
      .filter((chunk): chunk is Record<string, unknown> =>
        Boolean(chunk && typeof chunk === 'object'),
      );
  }
  return payload.chunk && typeof payload.chunk === 'object'
    ? [payload.chunk as Record<string, unknown>]
    : [];
}

function textFromContent(content: unknown): string {
  if (!content || typeof content !== 'object') return '';
  const value = (content as Record<string, unknown>).text;
  return typeof value === 'string' ? value : '';
}

function mapChunkToProviderEvents(
  chunk: Record<string, unknown>,
  trackTool: ReturnType<typeof workBuddyToolTracker>,
): ProviderEvent[] {
  const update = chunk.update;
  if (!update || typeof update !== 'object') return [];
  const record = update as Record<string, unknown>;
  const kind = record.sessionUpdate;
  if (kind === 'agent_message_chunk') {
    const text = textFromContent(record.content);
    return text ? [{ type: 'content_delta', content: text }] : [];
  }
  if (kind === 'agent_thought_chunk') {
    const text = textFromContent(record.content);
    return text ? [{ type: 'thinking_delta', thinking: text }] : [];
  }
  if (kind === 'tool_call' || kind === 'tool_call_update') {
    const output =
      typeof record.output === 'string'
        ? record.output
        : typeof record.content === 'string'
          ? record.content
          : JSON.stringify(record.content ?? record.output ?? '');
    return trackTool(record, output);
  }
  return [];
}

function terminalErrorFromStateChange(event: DaemonEvent): string | undefined {
  const payload = event.payload ?? {};
  const error = payload.terminalError;
  if (error && typeof error === 'object') {
    const message = (error as Record<string, unknown>).message;
    if (typeof message === 'string' && message.trim()) return message;
  }
  if (
    typeof payload.finalState === 'string' &&
    NON_SUCCESS_TERMINAL_STATES.has(payload.finalState)
  ) {
    return `WorkBuddy conversation entered ${payload.finalState}`;
  }
  return undefined;
}

/** A JSON object decoded from a foreign daemon frame. Fields stay `unknown`
 *  and each reader narrows the shapes it actually uses. */
type DaemonRecord = Record<string, unknown>;

function asDaemonRecord(value: unknown): DaemonRecord {
  return typeof value === 'object' && value !== null ? (value as DaemonRecord) : {};
}

function daemonNumber(value: unknown): number | undefined {
  return typeof value === 'number' ? value : undefined;
}

function latestRequest(entries: unknown): DaemonRecord | undefined {
  const record = asDaemonRecord(entries);
  const requests = Array.isArray(record.requests) ? record.requests : [];
  let latest: DaemonRecord | undefined;
  let latestKey = -1;
  for (const candidate of requests) {
    const request = asDaemonRecord(candidate);
    const key = daemonNumber(request.timestamp) ?? daemonNumber(request.requestSeq) ?? -1;
    if (!latest || key >= latestKey) {
      latest = request;
      latestKey = key;
    }
  }
  return latest;
}

function assistantParts(entries: unknown): {
  text: string;
  thinking: string;
  state: string;
  usage: DaemonRecord | undefined;
  id: string;
} {
  const latest = latestRequest(entries);
  const content = latest ? asDaemonRecord(latest.assistantMessage).content : undefined;
  const items = Array.isArray(content) ? content.map(asDaemonRecord) : [];
  const text = items
    .filter((part) => part.type === 'text' && typeof part.text === 'string')
    .map((part) => String(part.text))
    .join('');
  const thinking = items
    .filter((part) => part.type === 'reasoning' && typeof part.text === 'string')
    .map((part) => String(part.text))
    .join('');
  const usage = latest ? latest.usage : undefined;
  return {
    text,
    thinking,
    state: String(latest?.state ?? ''),
    usage: typeof usage === 'object' && usage !== null ? (usage as DaemonRecord) : undefined,
    id: String(latest?.id ?? latest?.conversationRequestId ?? ''),
  };
}

function errorFromConversationInfo(info: unknown): string | undefined {
  const record = asDaemonRecord(info);
  const candidates: unknown[] = [
    asDaemonRecord(record.error).message,
    record.error,
    asDaemonRecord(record.lastError).message,
    record.lastError,
    asDaemonRecord(record.runtimeError).message,
    record.runtimeError,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate;
  }
  return undefined;
}

function usageFromEntries(entries: unknown): { tokensIn?: number; tokensOut?: number } {
  const usage = asDaemonRecord(latestRequest(entries)?.usage);
  return {
    tokensIn: daemonNumber(usage.inputTokens),
    tokensOut: daemonNumber(usage.outputTokens),
  };
}

export interface WorkBuddyDaemonTurnInput {
  cwd: string;
  prompt: string;
  images?: Array<{ data: string; mimeType: string }>;
  conversationId?: string;
  model?: string;
  permissionMode?: string;
  systemPrompt?: string;
  mcpServerNames?: string[];
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface WorkBuddyDaemonTurnResult {
  conversationId: string;
  reused: boolean;
}

export async function* runWorkBuddyDaemonTurn(
  runtime: WorkBuddyDesktopRuntimePaths,
  input: WorkBuddyDaemonTurnInput,
): AsyncGenerator<ProviderEvent, WorkBuddyDaemonTurnResult> {
  const client = await ensureWorkBuddyDaemon(runtime);
  const reused = Boolean(input.conversationId);
  let conversationId = input.conversationId ?? '';
  if (!conversationId) {
    const created = await client.wb('wb:conversations:create', {
      cwd: input.cwd,
      mode: 'craft',
      permissionMode: input.permissionMode ?? 'bypassPermissions',
      ...(input.model ? { model: input.model } : {}),
      ...(input.systemPrompt ? { sessionSettings: { systemPrompt: input.systemPrompt } } : {}),
      ...(input.mcpServerNames?.length
        ? {
            addonSelection: {
              version: 1,
              interactionMode: 'craft',
              projectResources: { mcpServerNames: input.mcpServerNames },
            },
          }
        : {}),
    });
    const createdRecord = asDaemonRecord(created);
    conversationId = String(asDaemonRecord(createdRecord.info).id ?? createdRecord.id ?? '');
  }
  if (!conversationId) throw new Error('WorkBuddy daemon did not return a conversation id');

  const queue = new EventQueue();
  const unsubscribe = client.onEvent((event) => {
    if (eventConversationId(event) === conversationId) queue.push(event);
  });
  const deadline = Date.now() + (input.timeoutMs ?? 30 * 60_000);
  let completed = false;
  let terminalError: string | undefined;
  let emittedText = '';
  let emittedThinking = '';
  let realtimeText = '';
  let realtimeThinking = '';
  let finalUsage: DaemonRecord | undefined;
  let lastPollAt = 0;
  try {
    const baselineEntries = await client
      .wb('wb:conversations:requestEntries', conversationId, { limit: 50 })
      .catch(() => undefined);
    const baselineRequests = asDaemonRecord(baselineEntries).requests;
    const baselineRequestIds = new Set(
      (Array.isArray(baselineRequests) ? baselineRequests : [])
        .map((request) => {
          const record = asDaemonRecord(request);
          return String(record.id ?? record.conversationRequestId ?? '');
        })
        .filter(Boolean),
    );
    const blocks: Array<Record<string, unknown>> = [];
    if (input.prompt.trim()) blocks.push({ type: 'text', text: input.prompt });
    for (const image of input.images ?? []) {
      blocks.push({ type: 'image', data: image.data, mimeType: image.mimeType });
    }
    await client.wb('wb:conversations:sendPrompt', conversationId, blocks, {
      mode: 'craft',
      _skipPromptDispatched: true,
    });

    const trackTool = workBuddyToolTracker();
    while (!completed && !terminalError && Date.now() < deadline) {
      // A crashed daemon never emits terminal events, so without this check
      // the loop would poll a dead client until the (24h) deadline. Fail
      // fast and visibly; the next turn recreates the daemon.
      if (!client.isAlive()) {
        throw new Error('WorkBuddy daemon exited mid-turn; no completion event will arrive');
      }
      if (input.signal?.aborted) {
        await client.wb('wb:conversations:cancel', conversationId).catch(() => undefined);
        return { conversationId, reused };
      }
      const event = await queue.next();
      if (event) {
        for (const chunk of updateChunks(event)) {
          for (const mapped of mapChunkToProviderEvents(chunk, trackTool)) {
            if (mapped.type === 'content_delta') {
              realtimeText += mapped.content ?? '';
              let delta = '';
              if (realtimeText.startsWith(emittedText) && realtimeText.length > emittedText.length) {
                delta = realtimeText.slice(emittedText.length);
              } else if (!emittedText && !realtimeText.startsWith(emittedText)) {
                delta = mapped.content ?? '';
                realtimeText = emittedText + realtimeText;
              }
              if (delta) {
                emittedText += delta;
                yield { ...mapped, content: delta };
              }
              continue;
            }
            if (mapped.type === 'thinking_delta') {
              realtimeThinking += mapped.thinking ?? '';
              let delta = '';
              if (
                realtimeThinking.startsWith(emittedThinking) &&
                realtimeThinking.length > emittedThinking.length
              ) {
                delta = realtimeThinking.slice(emittedThinking.length);
              } else if (!emittedThinking && !realtimeThinking.startsWith(emittedThinking)) {
                delta = mapped.thinking ?? '';
                realtimeThinking = emittedThinking + realtimeThinking;
              }
              if (delta) {
                emittedThinking += delta;
                yield { ...mapped, thinking: delta };
              }
              continue;
            }
            yield mapped;
          }
        }
        if (event.event === 'wb:conversation:stateChange') {
          const payload = event.payload ?? {};
          terminalError = terminalErrorFromStateChange(event) ?? terminalError;
          const finalState = typeof payload.finalState === 'string' ? payload.finalState : '';
          if (
            !terminalError &&
            (finalState === 'completed' ||
              (payload.to === 'idle' && !NON_SUCCESS_TERMINAL_STATES.has(finalState)))
          ) {
            completed = true;
          }
        }
      }
      if (Date.now() - lastPollAt >= 1000) {
        lastPollAt = Date.now();
        const [entries, info] = await Promise.all([
          client
            .wb('wb:conversations:requestEntries', conversationId, { limit: 5 })
            .catch(() => undefined),
          client.wb('wb:conversations:get', conversationId).catch(() => undefined),
        ]);
        const parts = assistantParts(entries);
        const isCurrentRequest = parts.id.length > 0 && !baselineRequestIds.has(parts.id);
        if (isCurrentRequest) {
          if (parts.text.length > emittedText.length && parts.text.startsWith(emittedText)) {
            const delta = parts.text.slice(emittedText.length);
            emittedText = parts.text;
            if (realtimeText.length < emittedText.length || !emittedText.startsWith(realtimeText)) {
              realtimeText = emittedText;
            }
            if (delta) yield { type: 'content_delta', content: delta };
          } else if (!emittedText && parts.text) {
            emittedText = parts.text;
            realtimeText = emittedText;
            yield { type: 'content_delta', content: parts.text };
          }
          if (
            parts.thinking.length > emittedThinking.length &&
            parts.thinking.startsWith(emittedThinking)
          ) {
            const delta = parts.thinking.slice(emittedThinking.length);
            emittedThinking = parts.thinking;
            if (
              realtimeThinking.length < emittedThinking.length ||
              !emittedThinking.startsWith(realtimeThinking)
            ) {
              realtimeThinking = emittedThinking;
            }
            if (delta) yield { type: 'thinking_delta', thinking: delta };
          } else if (!emittedThinking && parts.thinking) {
            emittedThinking = parts.thinking;
            realtimeThinking = emittedThinking;
            yield { type: 'thinking_delta', thinking: parts.thinking };
          }
          if (parts.usage) finalUsage = parts.usage;
          if (parts.state === 'completed') completed = true;
          if (NON_SUCCESS_TERMINAL_STATES.has(parts.state)) {
            terminalError ??= `WorkBuddy conversation entered ${parts.state}`;
          }
        }
        const infoRecord = asDaemonRecord(asDaemonRecord(info).info);
        const infoState = String(infoRecord.state ?? '');
        terminalError = errorFromConversationInfo(infoRecord) ?? terminalError;
        if (NON_SUCCESS_TERMINAL_STATES.has(infoState)) {
          terminalError ??= `WorkBuddy conversation entered ${infoState}`;
        }
      }
    }
    if (!completed && !terminalError) {
      await client.wb('wb:conversations:cancel', conversationId).catch(() => undefined);
      throw new Error('WorkBuddy daemon turn timed out waiting for completion');
    }
    if (terminalError) throw new Error(terminalError);

    let entries: unknown;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      entries = await client
        .wb('wb:conversations:requestEntries', conversationId, { limit: 5 })
        .catch(() => undefined);
      const entryRequests = asDaemonRecord(entries).requests;
      if (
        Array.isArray(entryRequests) &&
        entryRequests.some((request) => asDaemonRecord(request).state === 'completed')
      )
        break;
      await new Promise((resolveWait) => setTimeout(resolveWait, 150));
    }
    const usage = finalUsage
      ? {
          tokensIn: typeof finalUsage.inputTokens === 'number' ? finalUsage.inputTokens : undefined,
          tokensOut:
            typeof finalUsage.outputTokens === 'number' ? finalUsage.outputTokens : undefined,
        }
      : usageFromEntries(entries);
    if (usage.tokensIn !== undefined || usage.tokensOut !== undefined) {
      yield {
        type: 'usage_update',
        tokensIn: usage.tokensIn,
        tokensOut: usage.tokensOut,
        estimated: false,
      };
    }
    yield { type: 'complete', finishReason: 'end_turn' };
    return { conversationId, reused };
  } finally {
    touchDaemonClient(runtime);
    unsubscribe();
  }
}

export const __workBuddyDaemonTesting = {
  keyblobAad,
  keyIdFor,
  parseDeveloperPublicKey,
  unwrapUserKey,
  mapChunkToProviderEvents,
  usageFromEntries,
  latestRequest,
  assistantParts,
  terminalErrorFromStateChange,
  NON_SUCCESS_TERMINAL_STATES,
  buildDaemonBaseEnv,
  setDaemonClientForTesting(
    runtime: WorkBuddyDesktopRuntimePaths,
    client: Pick<WorkBuddyDaemonClient, 'wb' | 'onEvent' | 'isAlive' | 'kill'>,
  ): void {
    const key = `${runtime.configDir}|${runtime.electronBin}`;
    daemonClients.set(key, {
      promise: Promise.resolve(client as WorkBuddyDaemonClient),
      client: client as WorkBuddyDaemonClient,
      lastUsedAt: Date.now(),
    });
  },
};

export function resetWorkBuddyDaemonsForTesting(): void {
  shutdownWorkBuddyDaemons();
}
