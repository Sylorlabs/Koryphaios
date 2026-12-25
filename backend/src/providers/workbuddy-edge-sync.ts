// WorkBuddy edge-sync backend control plane.
//
// This module is intentionally backend-only: it never automates WorkBuddy's
// UI. It uses WorkBuddy's local WBIPC authenticated request pipe to mint the
// same short-lived edge-channel credentials the desktop's built-in edge-sync
// extension uses, then publishes encrypted executor commands to WorkBuddy's
// cloud control channel. WorkBuddy's own resident edge-sync extension receives
// those commands and invokes wb:conversations:* inside the authenticated
// desktop daemon. Turn output is read back from the daemon-owned local JSONL
// conversation ledger and SDK state log.

import { spawn } from 'node:child_process';
import { connect, type Socket } from 'node:net';
import { createCipheriv, createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { hostname, homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import {
  locateWorkBuddyDesktopApp,
  resolveWorkBuddyDesktopRuntime,
} from './workbuddy-desktop-runtime';

const ULID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const EDGE_SDK_VERSION = '2.3.7';
const REQUEST_TIMEOUT_MS = 15_000;

type EdgeRecord = Record<string, unknown>;

function asEdgeRecord(value: unknown): EdgeRecord {
  return typeof value === 'object' && value !== null ? (value as EdgeRecord) : {};
}

interface WbipcEndpoint {
  endpoint: string;
  ticket: string;
}

interface EdgeCredentials {
  connectToken: string;
  publishToken: string;
  subscriptionTokens: Record<string, string>;
  encryptionKeys: Record<string, string>;
  signingKeys: Record<string, string>;
  apisixPublishUrl: string;
  cfWsUrl: string;
  maxPayloadBytes: number;
  expiresIn: number;
  renewBefore: number;
  keyVersion: number;
  serverTimeMs?: number;
}

interface CachedCredentials {
  credentials: EdgeCredentials;
  fetchedAt: number;
}

let cachedCredentials: CachedCredentials | null = null;
let credentialsInFlight: Promise<EdgeCredentials> | null = null;

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function encodeTranscript(
  role: 'client' | 'server',
  transcript: { protocol: number; endpoint: string; clientNonce: string; serverNonce: string },
): Buffer {
  const parts = [
    role === 'server' ? 'wbipc-s' : 'wbipc-c',
    String(transcript.protocol),
    transcript.endpoint,
    transcript.clientNonce,
    transcript.serverNonce,
  ];
  const chunks: Buffer[] = [];
  for (const part of parts) {
    const body = Buffer.from(part, 'utf8');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(body.length, 0);
    chunks.push(length, body);
  }
  return Buffer.concat(chunks);
}

function computeProof(
  ticket: string,
  role: 'client' | 'server',
  transcript: { protocol: number; endpoint: string; clientNonce: string; serverNonce: string },
): string {
  return createHmac('sha256', Buffer.from(ticket, 'utf8'))
    .update(encodeTranscript(role, transcript))
    .digest('base64url');
}

function ticketId(ticket: string): string {
  return createHash('sha256').update(ticket, 'utf8').digest('hex').slice(0, 16);
}

class WbipcClient {
  private socket: Socket | null = null;
  private buffer = Buffer.alloc(0);
  private nextId = 1;
  private clientNonce = '';
  private readonly pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private readonly channels = new Map<string, string>();
  private helloResolve: (() => void) | null = null;
  private helloReject: ((error: Error) => void) | null = null;

  constructor(private readonly endpoint: WbipcEndpoint) {}

  async connect(): Promise<void> {
    this.socket = connect({ path: this.endpoint.endpoint });
    await new Promise<void>((resolveConnect, rejectConnect) => {
      this.socket!.once('connect', () => resolveConnect());
      this.socket!.once('error', rejectConnect);
    });
    const hello = new Promise<void>((resolveHello, rejectHello) => {
      this.helloResolve = () => resolveHello();
      this.helloReject = rejectHello;
    });
    this.socket.on('data', (data) => this.onData(data as Buffer));
    this.socket.on('error', (error) => this.failAll(error));
    this.socket.on('close', () => this.failAll(new Error('WBIPC connection closed')));
    this.clientNonce = randomBytes(16).toString('base64url');
    this.send({
      type: 'session_hello',
      protocol_min: 1,
      protocol_max: 1,
      client_nonce: this.clientNonce,
      ticket_id: ticketId(this.endpoint.ticket),
      client: { kind: 'koryphaios', id: 'workbuddy-desktop-provider', version: '1' },
    });
    await hello;
  }

  private send(value: unknown): void {
    this.socket?.write(`${JSON.stringify(value)}\n`);
  }

  private onData(data: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, data]);
    for (;;) {
      const index = this.buffer.indexOf(10);
      if (index < 0) return;
      const line = this.buffer.subarray(0, index);
      this.buffer = this.buffer.subarray(index + 1);
      if (line.length === 0) continue;
      try {
        this.onFrame(JSON.parse(line.toString('utf8')));
      } catch {
        // Malformed frames are ignored; the broker closes on real protocol violations.
      }
    }
  }

  private onFrame(frame: unknown): void {
    const record = asEdgeRecord(frame);
    if (record.type === 'session_challenge') {
      const transcript = {
        protocol: Number(record.protocol),
        endpoint: this.endpoint.endpoint,
        clientNonce: this.clientNonce,
        serverNonce: String(record.server_nonce ?? ''),
      };
      this.send({
        type: 'session_prove',
        client_proof: computeProof(this.endpoint.ticket, 'client', transcript),
      });
      return;
    }
    if (record.type === 'session_hello_ack') {
      this.helloResolve?.();
      return;
    }
    if (record.type === 'session_hello_error') {
      this.helloReject?.(new Error(`WBIPC handshake failed: ${String(record.code ?? 'unknown')}`));
      return;
    }
    if (record.id === undefined) return;
    const pending = this.pending.get(String(record.id));
    if (!pending) return;
    this.pending.delete(String(record.id));
    if (record.error) {
      const frameError = asEdgeRecord(record.error);
      const error = new Error(String(frameError.message ?? 'WBIPC request failed')) as Error & {
        code?: unknown;
        data?: unknown;
      };
      error.code = frameError.code;
      error.data = frameError.data;
      pending.reject(error);
    } else {
      pending.resolve(record.result);
    }
  }

  private failAll(error: Error): void {
    this.helloReject?.(error);
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }

  private call(method: string, params: unknown, mode?: 'call' | 'stream'): Promise<unknown> {
    const id = this.nextId++;
    const result = new Promise<unknown>((resolveCall, rejectCall) => {
      this.pending.set(String(id), { resolve: resolveCall, reject: rejectCall });
    });
    this.send({ jsonrpc: '2.0', id, method, params, ...(mode ? { mode } : {}) });
    return result;
  }

  async listPipes(): Promise<unknown> {
    return this.call('broker/ListPipes', {});
  }

  async invoke(pipe: string, method: string, params: unknown): Promise<unknown> {
    if (!this.channels.has(pipe)) {
      const resolved = asEdgeRecord(await this.call('broker/GetPipe', { pipe }));
      if (typeof resolved.channel !== 'string') throw new Error('WBIPC broker returned no channel');
      this.channels.set(pipe, resolved.channel);
    }
    return this.call(`${this.channels.get(pipe)}/${method}`, params, 'call');
  }

  close(): void {
    try {
      this.socket?.destroy();
    } catch {
      // best effort
    }
  }
}

function readEndpoint(configDir: string): WbipcEndpoint | null {
  try {
    const parsed = JSON.parse(readFileSync(join(configDir, 'wbipc', 'endpoint.json'), 'utf8'));
    if (typeof parsed.endpoint === 'string' && typeof parsed.ticket === 'string') return parsed;
  } catch {
    // not running or not ready
  }
  return null;
}

function readDeviceId(configDir: string): string | null {
  for (const name of ['device-id', 'device-id.machine']) {
    try {
      const value = readFileSync(join(configDir, name), 'utf8').trim();
      if (/^[0-9a-f-]{36}$/i.test(value)) return value.toLowerCase();
    } catch {
      // try next
    }
  }
  return null;
}

function readUserId(configDir: string): string | null {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  try {
    const direct = readdirSync(configDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && uuid.test(entry.name))
      .map((entry) => entry.name)[0];
    if (direct) return direct.toLowerCase();
  } catch {
    // continue
  }
  try {
    const migration = JSON.parse(
      readFileSync(
        join(configDir, 'storage', 'device', 'global', 'user-data-migration.json'),
        'utf8',
      ),
    ) as { migrationOwner?: unknown };
    const match =
      typeof migration.migrationOwner === 'string'
        ? migration.migrationOwner.match(/user-([0-9a-f-]{36})-/i)
        : null;
    if (match?.[1]) return match[1].toLowerCase();
  } catch {
    // unavailable
  }
  return null;
}

function probeEndpointAlive(endpoint: string, timeoutMs = 750): Promise<boolean> {
  return new Promise((resolveProbe) => {
    const socket = connect({ path: endpoint });
    let settled = false;
    const finish = (alive: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveProbe(alive);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    socket.once('connect', () => {
      clearTimeout(timer);
      finish(true);
    });
    socket.once('error', () => {
      clearTimeout(timer);
      finish(false);
    });
  });
}

function hiddenWorkBuddyLaunch(configDir: string): { command: string; args: string[] } {
  const app = locateWorkBuddyDesktopApp();
  if (!app) {
    throw new Error(
      'WorkBuddy Desktop app was not found. Install WorkBuddy AI or set WORKBUDDY_DESKTOP_APP_PATH, then retry.',
    );
  }
  const runtime = resolveWorkBuddyDesktopRuntime(app);
  if (!runtime) {
    throw new Error(
      'WorkBuddy Desktop installation is incomplete; its embedded runtime could not be resolved.',
    );
  }
  void runtime;
  return {
    command: '/usr/bin/open',
    // LaunchServices' hidden/background open mode starts the signed-in desktop
    // backend without presenting its window. We intentionally do not use
    // --wb-window-app=office: that mode opens a transient visible office broker
    // window and then deliberately exits when idle. This is process launch only,
    // not UI automation; Kory never drives or inspects the window.
    args: ['-j', '-g', '-a', app.appPath],
  };
}

function launchHiddenWorkBuddyBackend(configDir: string): void {
  const launch = hiddenWorkBuddyLaunch(configDir);
  const env: Record<string, string | undefined> = {
    ...process.env,
    WORKBUDDY_CONFIG_DIR: configDir,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.WORKBUDDY_OPEN_FILE;
  const child = spawn(launch.command, launch.args, {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env,
  });
  child.once('error', () => {
    // The readiness loop below reports the actionable missing-broker error.
  });
  child.unref();
}

const WORKBUDDY_BACKEND_START_TIMEOUT_MS = 45_000;
let workBuddyBackendStartInFlight: Promise<void> | null = null;

async function ensureWorkBuddyBackendReadyUncoordinated(configDir: string): Promise<void> {
  const existing = readEndpoint(configDir);
  if (existing && (await probeEndpointAlive(existing.endpoint))) return;
  launchHiddenWorkBuddyBackend(configDir);
  const deadline = Date.now() + WORKBUDDY_BACKEND_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const endpoint = readEndpoint(configDir);
    if (endpoint && (await probeEndpointAlive(endpoint.endpoint))) return;
    await delay(500);
  }
  throw new Error(
    'WorkBuddy AI backend did not expose its WBIPC broker after a hidden backend launch. Sign in to WorkBuddy AI once, then retry.',
  );
}

export async function ensureWorkBuddyBackendReady(configDir: string): Promise<void> {
  if (!workBuddyBackendStartInFlight) {
    workBuddyBackendStartInFlight = ensureWorkBuddyBackendReadyUncoordinated(configDir).finally(
      () => {
        workBuddyBackendStartInFlight = null;
      },
    );
  }
  return workBuddyBackendStartInFlight;
}

async function withWorkBuddyWbipc<T>(
  configDir: string,
  fn: (client: WbipcClient) => Promise<T>,
): Promise<T> {
  await ensureWorkBuddyBackendReady(configDir);
  const endpoint = readEndpoint(configDir);
  if (!endpoint) throw new Error('WorkBuddy AI WBIPC broker is unavailable');
  const client = new WbipcClient(endpoint);
  try {
    await client.connect();
    return await fn(client);
  } finally {
    client.close();
  }
}

export async function listWorkBuddyPipes(configDir: string): Promise<unknown> {
  return withWorkBuddyWbipc(configDir, (client) => client.listPipes());
}

export async function invokeWorkBuddyPipe(
  configDir: string,
  pipe: string,
  method: string,
  params: unknown,
): Promise<unknown> {
  return withWorkBuddyWbipc(configDir, (client) => client.invoke(pipe, method, params));
}

async function fetchEdgeCredentials(configDir: string): Promise<EdgeCredentials> {
  await ensureWorkBuddyBackendReady(configDir);
  const endpoint = readEndpoint(configDir);
  const deviceId = readDeviceId(configDir);
  const userId = readUserId(configDir);
  if (!endpoint)
    throw new Error(
      'WorkBuddy AI is not running its local WBIPC broker. Open WorkBuddy AI and sign in, then retry.',
    );
  if (!deviceId || !userId) {
    throw new Error(
      'WorkBuddy AI device/account identity could not be read. Open WorkBuddy AI and sign in, then retry.',
    );
  }
  const client = new WbipcClient(endpoint);
  try {
    await client.connect();
    const body = {
      userId,
      deviceId,
      clientType: 'desktop',
      deviceName: hostname(),
      useDefaultScopes: true,
      chSdkVersion: EDGE_SDK_VERSION,
      capabilities: { decompress: ['zlib'] },
    };
    const response = asEdgeRecord(
      await client.invoke('wb.request', 'http.fetch', {
        method: 'POST',
        path: '/edge-cloud/credentials',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body_b64: Buffer.from(JSON.stringify(body)).toString('base64'),
      }),
    );
    const text = Buffer.from(String(response.body_b64 ?? ''), 'base64').toString('utf8');
    const parsed = JSON.parse(text) as { code?: number; message?: string; data?: EdgeCredentials };
    if (response.status !== 200 || !parsed.data?.publishToken || !parsed.data.encryptionKeys) {
      throw new Error(
        `WorkBuddy edge credential request failed (${response.status}): ${parsed.message ?? text.slice(0, 160)}`,
      );
    }
    return parsed.data;
  } finally {
    client.close();
  }
}

async function edgeCredentials(configDir: string, force = false): Promise<EdgeCredentials> {
  const now = Date.now();
  if (!force && cachedCredentials) {
    const usableMs = Math.max(
      60_000,
      (cachedCredentials.credentials.expiresIn - cachedCredentials.credentials.renewBefore - 20) *
        1000,
    );
    if (now - cachedCredentials.fetchedAt < usableMs) return cachedCredentials.credentials;
  }
  if (!credentialsInFlight) {
    credentialsInFlight = fetchEdgeCredentials(configDir)
      .then((credentials) => {
        cachedCredentials = { credentials, fetchedAt: Date.now() };
        return credentials;
      })
      .finally(() => {
        credentialsInFlight = null;
      });
  }
  return credentialsInFlight;
}

function generateUlid(): string {
  let timestamp = Date.now();
  let out = '';
  for (let index = 9; index >= 0; index -= 1) {
    out = ULID_ALPHABET[timestamp & 31] + out;
    timestamp = Math.floor(timestamp / 32);
  }
  let random = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of randomBytes(10)) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      random += ULID_ALPHABET[(buffer >>> bits) & 31];
    }
  }
  return out + random.slice(0, 16);
}

function channelScope(channel: string): string {
  const index = channel.indexOf(':');
  return index > 0 ? channel.slice(0, index) : channel;
}

function packEnvelope(
  payload: unknown,
  channel: string,
  credentials: EdgeCredentials,
  deviceId: string,
): Record<string, unknown>[] {
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const maxPayloadBytes = credentials.maxPayloadBytes || 49152;
  const partSizeMax = maxPayloadBytes - 1024;
  const partTotal = Math.max(1, Math.ceil(plaintext.length / partSizeMax));
  const msgId = generateUlid();
  const eventId = randomUUID();
  const keyVersion = credentials.keyVersion ?? 0;
  const encryptionKey = Buffer.from(credentials.encryptionKeys[channel] ?? '', 'base64');
  const signingKey = Buffer.from(credentials.signingKeys[channel] ?? '', 'base64');
  if (encryptionKey.length !== 32 || signingKey.length === 0) {
    throw new Error(`WorkBuddy edge credentials do not include keys for ${channel}`);
  }
  const envelopes: Record<string, unknown>[] = [];
  for (let partIndex = 0; partIndex < partTotal; partIndex += 1) {
    const slice = plaintext.subarray(
      partIndex * partSizeMax,
      Math.min((partIndex + 1) * partSizeMax, plaintext.length),
    );
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv);
    cipher.setAAD(Buffer.from(`${msgId}|${partIndex}|${partTotal}|${keyVersion}`, 'utf8'));
    const ciphertext = Buffer.concat([cipher.update(slice), cipher.final()]);
    const tag = cipher.getAuthTag();
    const unsigned = {
      v: 1,
      msgId,
      partIndex,
      partTotal,
      eventId,
      ts: Date.now(),
      iv: iv.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
      tag: tag.toString('base64'),
      keyVersion,
      senderDeviceId: deviceId,
    };
    const signatureInput = {
      v: unsigned.v,
      msgId: unsigned.msgId,
      partIndex: unsigned.partIndex,
      partTotal: unsigned.partTotal,
      eventId: unsigned.eventId,
      ts: unsigned.ts,
      iv: unsigned.iv,
      ciphertext: unsigned.ciphertext,
      tag: unsigned.tag,
      keyVersion: unsigned.keyVersion,
      senderDeviceId: unsigned.senderDeviceId,
    };
    const sig = createHmac('sha256', signingKey)
      .update(JSON.stringify(signatureInput), 'utf8')
      .digest('base64');
    envelopes.push({ ...unsigned, sig, traceOperation: 'request' });
  }
  return envelopes;
}

async function publishExecutorCommand(
  configDir: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const deviceId = readDeviceId(configDir);
  const userId = readUserId(configDir);
  if (!deviceId || !userId) throw new Error('WorkBuddy AI device/account identity is unavailable');
  const credentials = await edgeCredentials(configDir);
  const channel = `executor:${deviceId}`;
  for (const envelope of packEnvelope(payload, channel, credentials, deviceId)) {
    const response = await fetch(credentials.apisixPublishUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-channel': channel,
        'x-channel-scope': channelScope(channel),
        'x-user-id': userId,
        authorization: `Bearer ${credentials.publishToken}`,
      },
      body: JSON.stringify({ channel, data: envelope }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await response.text();
    if (!response.ok)
      throw new Error(`WorkBuddy edge publish failed (${response.status}): ${text.slice(0, 240)}`);
    const parsed = text
      ? (JSON.parse(text) as { error?: { code?: number; message?: string } })
      : {};
    if (parsed.error)
      throw new Error(
        `WorkBuddy edge publish rejected: ${parsed.error.message ?? parsed.error.code}`,
      );
  }
}

function canonicalWorkDir(cwd: string): string {
  try {
    return realpathSync.native(cwd);
  } catch {
    return resolve(cwd);
  }
}

function workBuddyProjectDirName(cwd: string): string {
  return canonicalWorkDir(cwd).replace(/^\/+/, '').replaceAll('/', '-');
}

function jsonlFilesForConversationDir(
  dir: string,
): Array<{ path: string; mtimeMs: number; ctimeMs: number }> {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith('.jsonl'))
      .map((name) => {
        const path = join(dir, name);
        const stat = statSync(path);
        return { path, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
      });
  } catch {
    return [];
  }
}

export interface WorkBuddyEdgeTurnResult {
  sessionId: string;
  text: string;
  tokensIn?: number;
  tokensOut?: number;
  error?: string;
}

function extractAssistantRows(path: string): Array<{
  id: string;
  text: string;
  status: string;
  tokensIn?: number;
  tokensOut?: number;
  error?: string;
}> {
  const rows: Array<{
    id: string;
    text: string;
    status: string;
    tokensIn?: number;
    tokensOut?: number;
    error?: string;
  }> = [];
  try {
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const row = asEdgeRecord(JSON.parse(line));
      const id = row.id;
      if (row.type !== 'message' || row.role !== 'assistant' || typeof id !== 'string')
        continue;
      const content = Array.isArray(row.content) ? row.content : [];
      const text = content
        .map((part: unknown) => {
          const value = asEdgeRecord(part);
          return value.type === 'output_text' && typeof value.text === 'string' ? value.text : '';
        })
        .join('');
      const providerData = asEdgeRecord(row.providerData);
      const usage = asEdgeRecord(providerData.usage ?? asEdgeRecord(row.message).usage);
      const errorMessage = asEdgeRecord(providerData.error).message;
      rows.push({
        id,
        text,
        status: typeof row.status === 'string' ? row.status : '',
        tokensIn:
          typeof usage.inputTokens === 'number'
            ? usage.inputTokens
            : typeof usage.input_tokens === 'number'
              ? usage.input_tokens
              : undefined,
        tokensOut:
          typeof usage.outputTokens === 'number'
            ? usage.outputTokens
            : typeof usage.output_tokens === 'number'
              ? usage.output_tokens
              : undefined,
        error: typeof errorMessage === 'string' ? errorMessage : undefined,
      });
    }
  } catch {
    // partial/unreadable ledger
  }
  return rows;
}

function findConversationStateLog(configDir: string, sessionId: string): string | null {
  const root = join(configDir, 'logs');
  try {
    for (const dateDir of readdirSync(root)) {
      const candidate = join(root, dateDir, 'sdk', 'conversations', `${sessionId}.log`);
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    // absent
  }
  return null;
}

function readConversationState(
  configDir: string,
  sessionId: string,
): { completed: boolean; error?: string } {
  const path = findConversationStateLog(configDir, sessionId);
  if (!path) return { completed: false };
  let completed = false;
  let error: string | undefined;
  const parseJsonSuffix = (line: string): EdgeRecord | null => {
    const index = line.indexOf('{');
    if (index < 0) return null;
    try {
      return JSON.parse(line.slice(index)) as EdgeRecord;
    } catch {
      return null;
    }
  };
  const refusalMessage = (line: string): string | undefined => {
    const parsed = parseJsonSuffix(line);
    const preview = parsed?.errorMessageMetaPreview;
    if (typeof preview === 'string') {
      try {
        const inner = JSON.parse(preview) as {
          message?: unknown;
          data?: { details?: unknown };
        };
        if (typeof inner.data?.details === 'string' && inner.data.details.trim()) {
          return inner.data.details;
        }
        if (typeof inner.message === 'string' && inner.message.trim()) return inner.message;
      } catch {
        if (preview.trim()) return preview.slice(0, 500);
      }
    }
    return undefined;
  };
  try {
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (line.includes('TURN_COMPLETED')) completed = true;
      if (line.includes('prompt:dispatch-failed:terminalError')) {
        const parsed = parseJsonSuffix(line);
        error =
          typeof parsed?.rawErrorMessage === 'string'
            ? parsed.rawErrorMessage
            : 'WorkBuddy prompt dispatch failed';
      }
      if (line.includes('runtime.applyStopReason') && line.includes('TURN_ERROR')) {
        error = refusalMessage(line) ?? error ?? 'WorkBuddy turn failed';
      } else if (line.includes('"input":"TURN_ERROR"') && !error) {
        error = 'WorkBuddy turn failed';
      }
    }
  } catch {
    // best effort
  }
  return { completed, error };
}

function stopEdgeSessionBestEffort(configDir: string, sessionId: string): void {
  const requestId = randomUUID();
  const replyUserId = readUserId(configDir);
  if (!replyUserId) return;
  void publishExecutorCommand(configDir, {
    type: 'session.stop',
    requestId,
    replyChannel: `reply:${requestId}#${replyUserId}`,
    sessionId,
  }).catch(() => {
    // best effort: the local turn is already ending
  });
}

async function runWorkBuddyEdgeTurnUncoordinated(input: {
  configDir: string;
  cwd: string;
  prompt: string;
  model?: string;
  permissionMode?: string;
  systemPrompt?: string;
  images?: Array<{ data: string; mimeType: string }>;
  sessionOptions?: Record<string, unknown>;
  timeoutMs?: number;
  signal?: AbortSignal;
  onAssistantText?: (text: string, usage?: { tokensIn?: number; tokensOut?: number }) => void;
}): Promise<WorkBuddyEdgeTurnResult> {
  const requestId = randomUUID();
  const replyUserId = readUserId(input.configDir);
  if (!replyUserId) throw new Error('WorkBuddy AI account identity is unavailable');
  const beforeDir = join(input.configDir, 'projects', workBuddyProjectDirName(input.cwd));
  const before = new Set(jsonlFilesForConversationDir(beforeDir).map((file) => file.path));
  const contentBlocks: Array<Record<string, unknown>> = [];
  if (input.prompt.trim()) contentBlocks.push({ type: 'text', text: input.prompt });
  for (const image of input.images ?? []) {
    contentBlocks.push({ type: 'image', data: image.data, mimeType: image.mimeType });
  }
  const sessionOptions: Record<string, unknown> = { ...(input.sessionOptions ?? {}) };
  if (input.systemPrompt) sessionOptions.systemPrompt = input.systemPrompt;
  const payload: Record<string, unknown> = {
    type: 'prompt.submit',
    requestId,
    replyChannel: `reply:${requestId}#${replyUserId}`,
    cwd: input.cwd,
    mode: 'bypassPermissions',
    permissionMode: input.permissionMode ?? 'bypassPermissions',
    locale: 'en-US',
    content: contentBlocks,
  };
  if (Object.keys(sessionOptions).length > 0) payload.sessionOptions = sessionOptions;
  // WorkBuddy 5.11 accepts concrete model pins, but an unavailable account model
  // aborts before dispatch. `auto` is the daemon's own default and is the safest
  // backend path; pinning remains opt-in for models known to be selectable.
  if (input.model && input.model !== 'auto') payload.model = input.model;
  if (input.systemPrompt) payload.systemPrompt = input.systemPrompt;

  await publishExecutorCommand(input.configDir, payload);

  const deadline = Date.now() + (input.timeoutMs ?? 10 * 60_000);
  let historyPath: string | null = null;
  const emittedAssistantRows = new Set<string>();
  while (Date.now() < deadline) {
    if (input.signal?.aborted) {
      if (historyPath) stopEdgeSessionBestEffort(input.configDir, basename(historyPath, '.jsonl'));
      throw new Error('WorkBuddy turn aborted');
    }
    if (!historyPath) {
      const files = jsonlFilesForConversationDir(beforeDir)
        .filter((file) => !before.has(file.path))
        .sort((a, b) => b.ctimeMs - a.ctimeMs);
      if (files[0]) historyPath = files[0].path;
    }
    if (historyPath) {
      const sessionId = basename(historyPath, '.jsonl');
      const rows = extractAssistantRows(historyPath);
      for (const row of rows) {
        if (
          row.text &&
          (row.status === 'completed' || row.status === 'streaming') &&
          !emittedAssistantRows.has(row.id)
        ) {
          emittedAssistantRows.add(row.id);
          input.onAssistantText?.(row.text, { tokensIn: row.tokensIn, tokensOut: row.tokensOut });
        }
      }
      const state = readConversationState(input.configDir, sessionId);
      const rowError = rows.find((row) => row.error)?.error;
      const terminalError = state.error ?? rowError;
      if (terminalError) {
        return { sessionId, text: rows.map((row) => row.text).join('\n'), error: terminalError };
      }
      const completedRow = rows.find((row) => row.status === 'completed' && row.text);
      if (state.completed || completedRow) {
        const finalRow = completedRow ?? rows[rows.length - 1];
        return {
          sessionId,
          text: rows
            .map((row) => row.text)
            .filter(Boolean)
            .join('\n\n'),
          tokensIn: finalRow?.tokensIn,
          tokensOut: finalRow?.tokensOut,
        };
      }
    }
    await delay(500);
  }
  if (historyPath) stopEdgeSessionBestEffort(input.configDir, basename(historyPath, '.jsonl'));
  throw new Error('WorkBuddy edge turn timed out waiting for the daemon conversation to finish');
}

const edgeTurnQueues = new Map<string, Promise<unknown>>();

/**
 * Serialize edge-created turns per working directory. `prompt.submit` is the
 * operation that creates the WorkBuddy conversation, but its ACK does not
 * include the new session id; the provider associates it by observing the new
 * ledger in the project directory. Serialization prevents two simultaneous
 * Kory turns in the same cwd from racing that association.
 */
export async function runWorkBuddyEdgeTurn(
  input: Parameters<typeof runWorkBuddyEdgeTurnUncoordinated>[0],
): Promise<WorkBuddyEdgeTurnResult> {
  const key = canonicalWorkDir(input.cwd);
  const previous = edgeTurnQueues.get(key) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(() => runWorkBuddyEdgeTurnUncoordinated(input));
  edgeTurnQueues.set(key, current);
  try {
    return await current;
  } finally {
    if (edgeTurnQueues.get(key) === current) edgeTurnQueues.delete(key);
  }
}

export const __workBuddyEdgeSyncTesting = {
  encodeTranscript,
  computeProof,
  ticketId,
  packEnvelope,
  extractAssistantRows,
  readConversationState,
  readDeviceId,
  readUserId,
  workBuddyProjectDirName,
  hiddenWorkBuddyLaunch,
  probeEndpointAlive,
};

export function resetWorkBuddyEdgeSyncForTesting(): void {
  cachedCredentials = null;
  credentialsInFlight = null;
  workBuddyBackendStartInFlight = null;
}
