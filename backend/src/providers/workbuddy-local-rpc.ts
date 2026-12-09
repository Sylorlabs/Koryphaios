// WorkBuddy edge-sync local RPC control plane.
//
// WorkBuddy's trusted edge-sync extension exposes a loopback-only WebSocket RPC
// endpoint inside the authenticated desktop process. Unlike the cloud edge
// channel, this invokes wb.conversations directly in the resident daemon: no UI
// automation, no cloud command relay, and no direct handling of WorkBuddy
// credentials. Access uses the extension's ephemeral local ticket and the
// standard WBIPC proof transcript.

import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ensureWorkBuddyBackendReady } from './workbuddy-edge-sync';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { ProviderEvent } from './types';

const PROTOCOL_VERSION = 2;
const SUBPROTOCOL = 'workbuddy.local-rpc.v2';
const CALL_TIMEOUT_MS = 30_000;
const POLL_INTERVAL_MS = 300;

interface EdgeRpcEndpoint {
  pid: number;
  port: number;
  ticket: string;
}

function execText(command: string, args: string[], timeout = 3000): Promise<string> {
  return new Promise((resolveExec, rejectExec) => {
    execFile(command, args, { timeout, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) rejectExec(error);
      else resolveExec(String(stdout));
    });
  });
}

function ticketId(ticket: string): string {
  return createHash('sha256').update(ticket, 'utf8').digest('hex').slice(0, 16);
}

function encodeTranscript(
  role: 'client' | 'server',
  transcript: { protocol: number; endpoint: string; clientNonce: string; serverNonce: string },
): Buffer {
  const chunks: Buffer[] = [];
  for (const part of [
    role === 'server' ? 'wbipc-s' : 'wbipc-c',
    String(transcript.protocol),
    transcript.endpoint,
    transcript.clientNonce,
    transcript.serverNonce,
  ]) {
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

async function discoverEndpointUncached(): Promise<EdgeRpcEndpoint | null> {
  let pidsText = '';
  try {
    pidsText = await execText('pgrep', ['-f', 'resources/extensions/edge-sync/server/index.cjs']);
  } catch {
    return null;
  }
  for (const line of pidsText.split('\n')) {
    const pid = Number(line.trim());
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) continue;
    let processText = '';
    try {
      processText = await execText('ps', ['eww', '-p', String(pid), '-o', 'command=']);
    } catch {
      continue;
    }
    if (!processText.includes('resources/extensions/edge-sync/server/index.cjs')) continue;
    const ticket = processText.match(/WB_EXTENSION_LOCAL_RPC_TICKET=([^\s]+)/)?.[1];
    if (!ticket) continue;
    let lsof = '';
    try {
      lsof = await execText('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-p', String(pid)]);
    } catch {
      continue;
    }
    const ports = [...lsof.matchAll(/TCP (?:localhost|127\.0\.0\.1|\*):(\d+) \(LISTEN\)/g)]
      .map((match) => Number(match[1]))
      .filter((port) => Number.isSafeInteger(port) && port > 0 && port < 65536);
    for (const port of ports) {
      const endpoint = { pid, port, ticket };
      // The extension normally has exactly one listener. Probing the handshake
      // here avoids confusing an unrelated extension helper port for local RPC.
      const probe = new EdgeSyncLocalRpcClient(endpoint);
      try {
        await probe.connect(1500);
        return endpoint;
      } catch {
        // try the next listener
      } finally {
        probe.close();
      }
    }
  }
  return null;
}

let endpointCache: EdgeRpcEndpoint | null = null;
let endpointCachedAt = 0;
let discoveryInFlight: Promise<EdgeRpcEndpoint | null> | null = null;

export async function ensureWorkBuddyEdgeLocalRpc(
  timeoutMs = 75_000,
): Promise<EdgeRpcEndpoint | null> {
  const deadline = Date.now() + timeoutMs;
  let backendStartRequested = false;
  while (Date.now() < deadline) {
    const endpoint = await discoverWorkBuddyEdgeLocalRpc();
    if (endpoint) return endpoint;
    if (!backendStartRequested) {
      backendStartRequested = true;
      const configDir = process.env.WORKBUDDY_CONFIG_DIR ?? join(homedir(), '.workbuddy-ai');
      ensureWorkBuddyBackendReady(configDir).catch(() => {
        // Discovery below reports the actionable unavailable error.
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 750));
  }
  return null;
}

export async function discoverWorkBuddyEdgeLocalRpc(): Promise<EdgeRpcEndpoint | null> {
  if (endpointCache && Date.now() - endpointCachedAt < 10_000) return endpointCache;
  if (!discoveryInFlight) {
    discoveryInFlight = discoverEndpointUncached().finally(() => {
      discoveryInFlight = null;
    });
  }
  const endpoint = await discoveryInFlight;
  endpointCache = endpoint;
  endpointCachedAt = Date.now();
  return endpoint;
}

export function resetWorkBuddyLocalRpcForTesting(): void {
  endpointCache = null;
  endpointCachedAt = 0;
  discoveryInFlight = null;
}

class EdgeSyncLocalRpcClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private readonly pending = new Map<
    string,
    { resolve: (value: any) => void; reject: (error: Error) => void }
  >();
  private readonly clientNonce = randomBytes(16).toString('base64url');
  private endpointUrl = '';

  constructor(private readonly endpoint: EdgeRpcEndpoint) {}

  async connect(timeoutMs = 5000): Promise<void> {
    this.endpointUrl = `ws://127.0.0.1:${this.endpoint.port}/rpc`;
    const ws = new WebSocket(this.endpointUrl, [SUBPROTOCOL]);
    this.ws = ws;
    let settled = false;
    await new Promise<void>((resolveConnect, rejectConnect) => {
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          rejectConnect(new Error('WorkBuddy local RPC handshake timed out'));
        }
      }, timeoutMs);
      timer.unref?.();
      ws.addEventListener('open', () => {
        ws.send(
          JSON.stringify({
            type: 'session_hello',
            protocol_min: PROTOCOL_VERSION,
            protocol_max: PROTOCOL_VERSION,
            client_nonce: this.clientNonce,
            ticket_id: ticketId(this.endpoint.ticket),
            client: { kind: 'koryphaios', id: 'workbuddy-desktop-provider', version: '1' },
          }),
        );
      });
      ws.addEventListener('message', (event) => {
        let frame: any;
        try {
          frame = JSON.parse(String(event.data));
        } catch {
          return;
        }
        if (frame?.type === 'session_challenge') {
          const transcript = {
            protocol: Number(frame.protocol),
            endpoint: this.endpointUrl,
            clientNonce: this.clientNonce,
            serverNonce: String(frame.server_nonce ?? ''),
          };
          ws.send(
            JSON.stringify({
              type: 'session_prove',
              client_proof: computeProof(this.endpoint.ticket, 'client', transcript),
            }),
          );
          return;
        }
        if (frame?.type === 'session_hello_ack') {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolveConnect();
          }
          return;
        }
        if (frame?.type === 'session_hello_error') {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            rejectConnect(
              new Error(`WorkBuddy local RPC handshake failed: ${frame.code ?? 'unknown'}`),
            );
          }
          return;
        }
        if (frame?.id === undefined) return;
        const pending = this.pending.get(String(frame.id));
        if (!pending) return;
        this.pending.delete(String(frame.id));
        if (frame.error)
          pending.reject(
            new Error(String(frame.error.message ?? 'WorkBuddy local RPC call failed')),
          );
        else pending.resolve(frame.result);
      });
      ws.addEventListener('close', () => {
        const error = new Error('WorkBuddy local RPC connection closed');
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          rejectConnect(error);
        }
        for (const pending of this.pending.values()) pending.reject(error);
        this.pending.clear();
      });
      ws.addEventListener('error', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          rejectConnect(new Error('WorkBuddy local RPC connection failed'));
        }
      });
    });
  }

  call(method: string, params: unknown, timeoutMs = CALL_TIMEOUT_MS): Promise<any> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('WorkBuddy local RPC is not connected'));
    }
    const id = `kory-${this.nextId++}`;
    const promise = new Promise<any>((resolveCall, rejectCall) => {
      this.pending.set(id, { resolve: resolveCall, reject: rejectCall });
    });
    this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params, timeout_ms: timeoutMs }));
    return promise;
  }

  async invokeWb(channel: string, args: unknown[], timeoutMs = CALL_TIMEOUT_MS): Promise<any> {
    const response = await this.call(
      'edge-sync/invokeWbAny',
      {
        channel,
        argsJson: JSON.stringify(args),
      },
      timeoutMs,
    );
    if (response?.ok !== true)
      throw new Error(String(response?.error ?? `WorkBuddy invoke failed: ${channel}`));
    return response.data?.result;
  }

  async invokeExtension(
    method: string,
    params: unknown,
    timeoutMs = CALL_TIMEOUT_MS,
  ): Promise<any> {
    const response = await this.call(`edge-sync/${method}`, params, timeoutMs);
    if (response?.ok !== true)
      throw new Error(String(response?.error ?? `WorkBuddy extension call failed: ${method}`));
    return response.data;
  }

  close(): void {
    try {
      this.ws?.close();
    } catch {
      // best effort
    }
    this.ws = null;
  }
}

function assistantParts(request: any): {
  text: string;
  thinking: string;
  state: string;
  usage: any;
} {
  const latest = Array.isArray(request?.requests)
    ? request.requests[request.requests.length - 1]
    : request;
  const content = latest?.assistantMessage?.content;
  const items = Array.isArray(content) ? content : [];
  const text = items
    .filter((part: any) => part?.type === 'text' && typeof part.text === 'string')
    .map((part: any) => part.text)
    .join('');
  const thinking = items
    .filter((part: any) => part?.type === 'reasoning' && typeof part.text === 'string')
    .map((part: any) => part.text)
    .join('');
  return {
    text,
    thinking,
    state: String(latest?.state ?? ''),
    usage: latest?.usage,
  };
}

function errorFromConversationInfo(info: any): string | undefined {
  const candidates = [
    info?.error?.message,
    info?.error,
    info?.lastError?.message,
    info?.lastError,
    info?.runtimeError?.message,
    info?.runtimeError,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate;
  }
  return undefined;
}

export interface WorkBuddyLocalRpcTurnInput {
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

export interface WorkBuddyLocalRpcTurnResult {
  conversationId: string;
  reused: boolean;
}

export async function* runWorkBuddyLocalRpcTurn(
  input: WorkBuddyLocalRpcTurnInput,
): AsyncGenerator<ProviderEvent, WorkBuddyLocalRpcTurnResult> {
  const endpoint = await ensureWorkBuddyEdgeLocalRpc();
  if (!endpoint) {
    throw new Error(
      'WorkBuddy edge-sync local RPC is unavailable after a hidden backend launch. Sign in to WorkBuddy AI once, then retry.',
    );
  }
  const client = new EdgeSyncLocalRpcClient(endpoint);
  await client.connect();
  const reused = Boolean(input.conversationId);
  let conversationId = input.conversationId ?? '';
  try {
    const blocks: Array<Record<string, unknown>> = [];
    if (input.prompt.trim()) blocks.push({ type: 'text', text: input.prompt });
    for (const image of input.images ?? []) {
      blocks.push({ type: 'image', data: image.data, mimeType: image.mimeType });
    }
    const createParams: Record<string, unknown> = input.conversationId
      ? {}
      : {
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
        };
    const sent = await client.invokeExtension('invokeSendPrompt', {
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      blocks,
      createParams,
      options: { mode: 'craft', _skipPromptDispatched: true },
    });
    conversationId = String(
      sent?.conversationId ?? sent?.newConversationId ?? conversationId ?? '',
    );
    if (!conversationId) throw new Error('WorkBuddy did not return a conversation id');

    const deadline = Date.now() + (input.timeoutMs ?? 30 * 60_000);
    let emittedText = '';
    let emittedThinking = '';
    let completed = false;
    let terminalError: string | undefined;
    let finalUsage: any;
    while (Date.now() < deadline) {
      if (input.signal?.aborted) {
        await client
          .invokeExtension('invokeCancel', { conversationId }, 5000)
          .catch(() => undefined);
        return { conversationId, reused };
      }
      let entries: any;
      let info: any;
      try {
        entries = await client.invokeWb(
          'wb:conversations:requestEntries',
          [conversationId, { limit: 5 }],
          10000,
        );
        info = await client.invokeWb('wb:conversations:get', [conversationId], 10000);
      } catch {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, POLL_INTERVAL_MS));
        continue;
      }
      const parts = assistantParts(entries);
      if (parts.text.length > emittedText.length) {
        const delta = parts.text.slice(emittedText.length);
        emittedText = parts.text;
        if (delta) yield { type: 'content_delta', content: delta };
      } else if (parts.text && parts.text !== emittedText) {
        // A rewritten partial row is authoritative; do not try to un-emit the
        // old suffix. Keep the longer prefix contract of provider streams.
        emittedText = parts.text;
      }
      if (parts.thinking.length > emittedThinking.length) {
        const delta = parts.thinking.slice(emittedThinking.length);
        emittedThinking = parts.thinking;
        if (delta) yield { type: 'thinking_delta', thinking: delta };
      }
      if (parts.usage) finalUsage = parts.usage;
      const state = String(info?.info?.state ?? '');
      terminalError = errorFromConversationInfo(info?.info) ?? terminalError;
      if (parts.state === 'completed') completed = true;
      if (state === 'error' || state === 'cancelled' || parts.state === 'error') {
        terminalError ??= `WorkBuddy conversation entered ${state || parts.state}`;
      }
      if (completed || terminalError) break;
      await new Promise((resolveDelay) => setTimeout(resolveDelay, POLL_INTERVAL_MS));
    }
    if (!completed && !terminalError) {
      await client.invokeExtension('invokeCancel', { conversationId }, 5000).catch(() => undefined);
      throw new Error('WorkBuddy local RPC turn timed out waiting for the conversation to finish');
    }
    if (terminalError) throw new Error(terminalError);
    if (finalUsage) {
      const tokensIn =
        typeof finalUsage.inputTokens === 'number' ? finalUsage.inputTokens : undefined;
      const tokensOut =
        typeof finalUsage.outputTokens === 'number' ? finalUsage.outputTokens : undefined;
      if (tokensIn !== undefined || tokensOut !== undefined) {
        yield {
          type: 'usage_update',
          tokensIn,
          tokensOut,
          tokensCacheRead:
            typeof finalUsage.details?.promptCacheHitTokens === 'number'
              ? finalUsage.details.promptCacheHitTokens
              : undefined,
          tokensCacheWrite:
            typeof finalUsage.details?.promptCacheWriteTokens === 'number'
              ? finalUsage.details.promptCacheWriteTokens
              : undefined,
          estimated: false,
        };
      }
    }
    yield { type: 'complete', finishReason: 'end_turn' };
    return { conversationId, reused };
  } finally {
    client.close();
  }
}

export const __workBuddyLocalRpcTesting = {
  ticketId,
  encodeTranscript,
  computeProof,
  assistantParts,
};
