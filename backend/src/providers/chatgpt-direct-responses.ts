/**
 * Direct Responses API transport for the Codex Auth ChatGPT plan connection.
 *
 * The public OpenAI Responses endpoint is used with `store: false` and
 * `stream: true`. Every request carries the full history in `input` and groups
 * Kory's tools in one namespace. Koryphaios owns approvals, tool execution,
 * tool results and transcript display through the normal ProviderEvent stream.
 *
 * Preview restrictions (https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations):
 * - no `previous_response_id`, `temperature`, `max_output_tokens`, `top_p`,
 *   `truncation`, `background`, `conversation`, `metadata`, `user`, etc.
 * - system items are rejected in `input`; use `instructions` or developer
 *   messages.
 * - tools are grouped as a namespaced function tool set.
 */

import type {
  ProviderContentBlock,
  ProviderEvent,
  ProviderMessage,
  ProviderToolDef,
  StreamRequest,
} from './types';
import {
  CHATGPT_API_BASE,
  ChatgptDirectAuthError,
  describeChatgptDirectFailure,
  describeChatgptDirectHttpFailure,
} from './chatgpt-direct-auth';
import { providerLog } from '../logger';

export const KORY_TOOL_NAMESPACE = 'kory';

export function wireToolName(original: string): string {
  const stripped = original.startsWith(`${KORY_TOOL_NAMESPACE}__`)
    ? original.slice(KORY_TOOL_NAMESPACE.length + 2)
    : original;
  const sanitized = stripped.replace(/[^A-Za-z0-9_-]/g, '_');
  return sanitized || 'tool';
}

export function buildChatgptResponsesTools(tools: ProviderToolDef[] | undefined): {
  tools: unknown[];
  wireToOriginal: Map<string, string>;
} {
  const list = tools ?? [];
  const wireToOriginal = new Map<string, string>();
  if (list.length === 0) return { tools: [], wireToOriginal };
  const used = new Set<string>();
  const functions = list.map((tool, index) => {
    let wire = wireToolName(tool.name);
    if (used.has(wire)) wire = `${wire}_${index}`;
    used.add(wire);
    if (!wireToOriginal.has(wire)) wireToOriginal.set(wire, tool.name);
    const schema =
      tool.inputSchema && typeof tool.inputSchema === 'object'
        ? tool.inputSchema
        : { type: 'object', properties: {} };
    return {
      type: 'function',
      name: wire,
      description: tool.description,
      parameters: schema,
    };
  });
  return {
    tools: [
      {
        type: 'namespace',
        name: KORY_TOOL_NAMESPACE,
        description:
          'Koryphaios session and workspace tools. Call these directly; Koryphaios executes each tool and returns its result.',
        tools: functions,
      },
    ],
    wireToOriginal,
  };
}

export function resolveResponsesToolCallName(
  namespace: string | undefined,
  name: string,
  wireToOriginal: ReadonlyMap<string, string>,
  allowed: ReadonlySet<string>,
): string {
  const rawName = name.trim();
  const ns = (namespace ?? '').trim();
  const mapped = wireToOriginal.get(rawName);
  if (mapped) return mapped;
  if (ns === '' || ns === KORY_TOOL_NAMESPACE) {
    const prefixed = ns ? `${ns}__${rawName}` : rawName;
    if (allowed.has(prefixed)) return prefixed;
    return rawName;
  }
  const underscore = `${ns}__${rawName}`;
  if (allowed.has(underscore)) return underscore;
  const dotted = `${ns}.${rawName}`;
  if (allowed.has(dotted)) return dotted;
  return rawName;
}

export function responsesReasoningParam(level: string | undefined, advertised?: readonly string[]): { effort: string; summary: 'auto' } | undefined {
  const normalized = level?.trim().toLowerCase();
  if (!normalized || normalized === 'none') return undefined;
  const reported = advertised?.find((effort) => effort.toLowerCase() === normalized);
  if (reported || normalized === 'minimal' || normalized === 'low' || normalized === 'medium' || normalized === 'high') {
    return { effort: reported ?? normalized, summary: 'auto' };
  }
  if (normalized === 'xhigh' || normalized === 'max') return { effort: 'high', summary: 'auto' };
  return undefined;
}

function imageDataUrl(block: ProviderContentBlock): string {
  const mime = block.imageMimeType?.trim() || 'image/png';
  return `data:${mime};base64,${block.imageData ?? ''}`;
}

function textFromBlocks(blocks: ProviderContentBlock[]): string {
  return blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('');
}

function functionCallItem(toolCall: { id: string; name: string; input?: Record<string, unknown> }): Record<string, unknown> {
  return {
    type: 'function_call',
    call_id: toolCall.id,
    namespace: KORY_TOOL_NAMESPACE,
    name: wireToolName(toolCall.name),
    arguments: JSON.stringify(toolCall.input ?? {}),
  };
}

function functionCallOutputItem(callId: string, output: string): Record<string, unknown> {
  return {
    type: 'function_call_output',
    call_id: callId,
    output,
  };
}

/**
 * Convert Koryphaios history into Responses `input` items. History is sent in
 * full on every request because the flow never stores responses server-side.
 */
export function buildChatgptResponsesInput(request: Pick<StreamRequest, 'messages' | 'systemPrompt'>): {
  instructions?: string;
  input: Record<string, unknown>[];
} {
  const input: Record<string, unknown>[] = [];
  const instructions = request.systemPrompt?.trim() || undefined;

  const pushSystem = (message: ProviderMessage) => {
    const text =
      typeof message.content === 'string' ? message.content : textFromBlocks(message.content);
    if (!text.trim()) return;
    // Explicit role "system" items are rejected by the ChatGPT plan route;
    // developer messages are the supported equivalent.
    input.push({
      type: 'message',
      role: 'developer',
      content: [{ type: 'input_text', text }],
    });
  };

  for (const message of request.messages) {
    if (message.role === 'system') {
      pushSystem(message);
      continue;
    }

    if (message.role === 'tool') {
      if (typeof message.content === 'string') {
        if (message.tool_call_id) {
          input.push(functionCallOutputItem(message.tool_call_id, message.content));
        }
        continue;
      }
      const blocks = message.content;
      const results = blocks.filter((block) => block.type === 'tool_result');
      if (results.length > 0) {
        for (const result of results) {
          const callId = result.toolCallId ?? message.tool_call_id;
          if (callId) input.push(functionCallOutputItem(callId, result.toolOutput ?? ''));
        }
        continue;
      }
      const text = textFromBlocks(blocks);
      const images = blocks.filter((block) => block.type === 'image');
      const output = [text, ...images.map(() => '[image omitted from tool output]')]
        .filter(Boolean)
        .join('\n');
      if (message.tool_call_id) input.push(functionCallOutputItem(message.tool_call_id, output));
      continue;
    }

    if (message.role === 'user') {
      if (typeof message.content === 'string') {
        input.push({
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: message.content }],
        });
        continue;
      }
      const blocks = message.content;
      const userParts: Record<string, unknown>[] = [];
      const toolResults: Record<string, unknown>[] = [];
      for (const block of blocks) {
        if (block.type === 'text') {
          userParts.push({ type: 'input_text', text: block.text ?? '' });
        } else if (block.type === 'image' && block.imageData) {
          userParts.push({ type: 'input_image', image_url: imageDataUrl(block) });
        } else if (block.type === 'audio' || block.type === 'video') {
          userParts.push({ type: 'input_text', text: `[${block.type} input is not supported]` });
        } else if (block.type === 'tool_result' && block.toolCallId) {
          toolResults.push(functionCallOutputItem(block.toolCallId, block.toolOutput ?? ''));
        }
      }
      if (userParts.length > 0) {
        input.push({ type: 'message', role: 'user', content: userParts });
      }
      input.push(...toolResults);
      continue;
    }

    // assistant
    if (typeof message.content === 'string') {
      if (message.content) {
        input.push({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: message.content }],
        });
      }
      for (const toolCall of message.tool_calls ?? []) {
        input.push(functionCallItem(toolCall));
      }
      continue;
    }
    const blocks = message.content;
    const text = textFromBlocks(blocks);
    if (text) {
      input.push({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text }],
      });
    }
    for (const block of blocks) {
      if (block.type === 'tool_use') {
        input.push(
          functionCallItem({
            id: block.toolCallId ?? '',
            name: block.toolName ?? '',
            input: block.toolInput ?? {},
          }),
        );
      }
    }
    for (const toolCall of message.tool_calls ?? []) {
      input.push(functionCallItem(toolCall));
    }
  }

  return { ...(instructions ? { instructions } : {}), input };
}

export interface BuiltChatgptResponsesRequest {
  body: Record<string, unknown>;
  wireToOriginal: Map<string, string>;
}

export function buildChatgptResponsesRequest(
  request: StreamRequest,
  options: { serviceTier?: string; reasoningLevels?: readonly string[] } = {},
): BuiltChatgptResponsesRequest {
  const { instructions, input } = buildChatgptResponsesInput(request);
  const { tools, wireToOriginal } = buildChatgptResponsesTools(request.tools);
  const reasoning = responsesReasoningParam(request.reasoningLevel, options.reasoningLevels) ??
    (!request.reasoningLevel && options.reasoningLevels?.some((level) => level !== 'none')
      ? { summary: 'auto' }
      : undefined);
  const body: Record<string, unknown> = {
    model: request.model,
    input,
    store: false,
    stream: true,
  };
  if (instructions) body.instructions = instructions;
  if (tools.length > 0) body.tools = tools;
  if (reasoning) body.reasoning = reasoning;
  if (options.serviceTier) body.service_tier = options.serviceTier;
  return { body, wireToOriginal };
}

// ─── SSE parsing ────────────────────────────────────────────────────────────

export interface SseFrame {
  event?: string;
  data: string;
}

export function parseSseFrame(raw: string): SseFrame | null {
  let event: string | undefined;
  const dataLines: string[] = [];
  for (const line of raw.split('\n')) {
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('event:')) {
      event = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.startsWith('data: ') ? line.slice(6) : line.slice(5));
    }
  }
  if (dataLines.length === 0) return null;
  return { ...(event ? { event } : {}), data: dataLines.join('\n') };
}

export async function* parseSseStream(body: ReadableStream<Uint8Array>): AsyncGenerator<SseFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      buffer = buffer.replace(/\r\n/g, '\n');
      let separator = buffer.indexOf('\n\n');
      while (separator !== -1) {
        const raw = buffer.slice(0, separator);
        buffer = buffer.slice(separator + 2);
        const frame = parseSseFrame(raw);
        if (frame) yield frame;
        separator = buffer.indexOf('\n\n');
      }
    }
    buffer += decoder.decode();
    buffer = buffer.replace(/\r\n/g, '\n');
    if (buffer.trim()) {
      const frame = parseSseFrame(buffer);
      if (frame) yield frame;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      /* already closed */
    }
    reader.releaseLock();
  }
}

// ─── Streaming transport ────────────────────────────────────────────────────

export interface ChatgptResponsesStreamOptions {
  accessToken: string;
  serviceTier?: string;
  reasoningLevels?: readonly string[];
  fetchImpl?: typeof fetch;
  endpoint?: string;
  /** Refresh the access token once after a 401 that happened before content. */
  refreshAccessToken?: () => Promise<string>;
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function requestIdOf(response: Response): string | undefined {
  return (
    response.headers.get('x-request-id') ??
    response.headers.get('openai-request-id') ??
    undefined
  );
}

interface ToolBuffer {
  callId: string;
  toolName: string;
  args: string;
  sent: number;
  started: boolean;
  stopped: boolean;
}

/**
 * Stream one Responses API request as Koryphaios ProviderEvents. The stream is
 * successful only after `response.completed`.
 */
export async function* streamChatgptDirectResponses(
  request: StreamRequest,
  options: ChatgptResponsesStreamOptions,
): AsyncGenerator<ProviderEvent> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const endpoint = options.endpoint ?? `${CHATGPT_API_BASE}/responses`;
  const built = buildChatgptResponsesRequest(request, options);
  let accessToken = options.accessToken;
  let refreshed = false;

  let response: Response | null = null;
  for (;;) {
    try {
      response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          'User-Agent': 'Koryphaios/1.0',
        },
        body: JSON.stringify(built.body),
        signal: request.signal,
      });
    } catch (error: unknown) {
      if (request.signal?.aborted) return;
      providerLog.warn(
        { provider: 'codex-auth', error: error instanceof Error ? error.message : String(error) },
        'Direct ChatGPT request could not reach the API',
      );
      yield {
        type: 'error',
        error: `Could not reach ChatGPT: ${error instanceof Error ? error.message : String(error)}`,
        errorTransient: true,
      };
      return;
    }
    if (response.status === 401 && !refreshed && options.refreshAccessToken) {
      refreshed = true;
      try {
        accessToken = await options.refreshAccessToken();
        continue;
      } catch (error: unknown) {
        const message =
          error instanceof Error ? error.message : 'The ChatGPT sign-in expired. Sign in again.';
        yield {
          type: 'error',
          error: message,
          errorTransient: error instanceof ChatgptDirectAuthError ? error.transient : false,
        };
        return;
      }
    }
    break;
  }

  if (!response) return;
  if (!response.ok) {
    const bodyText = await response.text().catch(() => '');
    const failure = describeChatgptDirectHttpFailure(
      response.status,
      bodyText,
      requestIdOf(response),
    );
    yield { type: 'error', error: failure.message, errorTransient: failure.transient };
    return;
  }
  if (!response.body) {
    yield {
      type: 'error',
      error: 'ChatGPT returned an empty response stream.',
      errorTransient: true,
    };
    return;
  }

  const allowedTools = new Set((request.tools ?? []).map((tool) => tool.name));
  const wireToOriginal = built.wireToOriginal;
  const toolByCallId = new Map<string, ToolBuffer>();
  const toolByItemId = new Map<string, ToolBuffer>();
  let sawCompleted = false;
  let sawError = false;
  let fallbackCallSeq = 0;
  let reasoningOpen = false;
  const reasoningTextSeen = new Set<string>();
  const reasoningSectionKey = (itemId: unknown, section: unknown, kind: string) =>
    `${String(itemId ?? '')}:${String(section ?? 0)}:${kind}`;

  function* finishReasoningItem(item: Record<string, unknown>): Generator<ProviderEvent> {
    if (Array.isArray(item.summary)) {
      for (const [index, part] of item.summary.entries()) {
        const key = reasoningSectionKey(item.id, index, 'summary');
        if (reasoningTextSeen.has(key) || !part || typeof part.text !== 'string' || !part.text) continue;
        reasoningTextSeen.add(key);
        yield { type: 'thinking_delta', thinking: part.text, reasoningKind: 'summary', ...(!reasoningOpen && { timeUnknown: true }) };
        if (!reasoningOpen) yield { type: 'thinking_stop', timeUnknown: true };
      }
    }
    if (reasoningOpen) {
      reasoningOpen = false;
      yield { type: 'thinking_stop' };
    }
  }

  const ensureTool = (item: {
    id?: string;
    call_id?: string;
    name?: string;
    namespace?: string;
    arguments?: string;
  }): ToolBuffer => {
    const callId =
      stringOrUndefined(item.call_id) ??
      stringOrUndefined(item.id) ??
      `chatgpt_call_${++fallbackCallSeq}`;
    let buffer = toolByCallId.get(callId);
    if (!buffer) {
      buffer = {
        callId,
        toolName: resolveResponsesToolCallName(
          item.namespace,
          item.name ?? '',
          wireToOriginal,
          allowedTools,
        ),
        args: typeof item.arguments === 'string' ? item.arguments : '',
        sent: 0,
        started: false,
        stopped: false,
      };
      toolByCallId.set(callId, buffer);
    }
    if (item.id) toolByItemId.set(item.id, buffer);
    return buffer;
  };

  try {
    for await (const frame of parseSseStream(response.body)) {
      if (request.signal?.aborted) return;
      if (frame.data === '[DONE]') break;
      let event: Record<string, unknown>;
      try {
        const parsed = JSON.parse(frame.data) as unknown;
        if (!parsed || typeof parsed !== 'object') continue;
        event = parsed as Record<string, unknown>;
      } catch {
        continue;
      }
      const type = typeof event.type === 'string' ? event.type : frame.event ?? '';

      switch (type) {
        case 'response.output_text.delta': {
          const delta = typeof event.delta === 'string' ? event.delta : '';
          if (delta) {
            if (reasoningOpen) {
              reasoningOpen = false;
              yield { type: 'thinking_stop' };
            }
            yield { type: 'content_delta', content: delta };
          }
          break;
        }
        case 'response.reasoning_summary_text.delta':
        case 'response.reasoning_text.delta': {
          const delta = typeof event.delta === 'string' ? event.delta : '';
          if (delta) {
            const reasoningKind = type === 'response.reasoning_summary_text.delta' ? 'summary' : 'trace';
            reasoningTextSeen.add(reasoningSectionKey(event.item_id, event.summary_index ?? event.content_index, reasoningKind));
            reasoningOpen = true;
            yield { type: 'thinking_delta', thinking: delta, reasoningKind };
          }
          break;
        }
        case 'response.reasoning_summary_text.done':
        case 'response.reasoning_text.done': {
          const reasoningKind = type === 'response.reasoning_summary_text.done' ? 'summary' : 'trace';
          const key = reasoningSectionKey(event.item_id, event.summary_index ?? event.content_index, reasoningKind);
          const value = typeof event.text === 'string' ? event.text : '';
          if (value && !reasoningTextSeen.has(key)) {
            reasoningTextSeen.add(key);
            yield { type: 'thinking_delta', thinking: value, reasoningKind, ...(!reasoningOpen && { timeUnknown: true }) };
            if (!reasoningOpen) yield { type: 'thinking_stop', timeUnknown: true };
          }
          break;
        }
        case 'response.output_item.added': {
          const item = (event.item ?? null) as Record<string, unknown> | null;
          if (item?.type === 'reasoning') {
            reasoningOpen = true;
            yield { type: 'thinking_delta', started: true };
          }
          if (item && item.type === 'function_call') {
            if (reasoningOpen) {
              reasoningOpen = false;
              yield { type: 'thinking_stop' };
            }
            const buffer = ensureTool(item as Parameters<typeof ensureTool>[0]);
            if (!buffer.started && buffer.toolName) {
              buffer.started = true;
              yield { type: 'tool_use_start', toolCallId: buffer.callId, toolName: buffer.toolName };
              if (buffer.args) {
                buffer.sent = buffer.args.length;
                yield {
                  type: 'tool_use_delta',
                  toolCallId: buffer.callId,
                  toolName: buffer.toolName,
                  toolInput: buffer.args,
                };
              }
            }
          }
          break;
        }
        case 'response.function_call_arguments.delta': {
          const buffer =
            toolByItemId.get(stringOrUndefined(event.item_id) ?? '') ??
            toolByCallId.get(stringOrUndefined(event.call_id) ?? '');
          const delta = typeof event.delta === 'string' ? event.delta : '';
          if (buffer && delta) {
            if (!buffer.started) {
              buffer.started = true;
              yield { type: 'tool_use_start', toolCallId: buffer.callId, toolName: buffer.toolName };
            }
            buffer.args += delta;
            buffer.sent = buffer.args.length;
            yield {
              type: 'tool_use_delta',
              toolCallId: buffer.callId,
              toolName: buffer.toolName,
              toolInput: delta,
            };
          }
          break;
        }
        case 'response.function_call_arguments.done': {
          const buffer =
            toolByItemId.get(stringOrUndefined(event.item_id) ?? '') ??
            toolByCallId.get(stringOrUndefined(event.call_id) ?? '');
          const args = typeof event.arguments === 'string' ? event.arguments : undefined;
          if (buffer && args !== undefined) {
            // The done payload is authoritative. Stream any tail the deltas
            // did not carry yet, then keep it for tool_use_stop.
            if (buffer.args.length < args.length) {
              const tail = args.slice(buffer.args.length);
              buffer.args = args;
              buffer.sent = args.length;
              yield {
                type: 'tool_use_delta',
                toolCallId: buffer.callId,
                toolName: buffer.toolName,
                toolInput: tail,
              };
            } else {
              buffer.args = args;
            }
          }
          break;
        }
        case 'response.output_item.done': {
          const item = (event.item ?? null) as Record<string, unknown> | null;
          if (item?.type === 'reasoning') yield* finishReasoningItem(item);
          if (item && item.type === 'function_call') {
            const buffer = ensureTool(item as Parameters<typeof ensureTool>[0]);
            const finalArgs =
              typeof item.arguments === 'string' && item.arguments.length > 0
                ? item.arguments
                : buffer.args;
            if (!buffer.started && buffer.toolName) {
              buffer.started = true;
              yield { type: 'tool_use_start', toolCallId: buffer.callId, toolName: buffer.toolName };
            }
            if (finalArgs.length > buffer.sent) {
              const tail = finalArgs.slice(buffer.sent);
              buffer.sent = finalArgs.length;
              buffer.args = finalArgs;
              yield {
                type: 'tool_use_delta',
                toolCallId: buffer.callId,
                toolName: buffer.toolName,
                toolInput: tail,
              };
            }
            if (!buffer.stopped) {
              buffer.stopped = true;
              yield {
                type: 'tool_use_stop',
                toolCallId: buffer.callId,
                toolName: buffer.toolName,
                toolInput: finalArgs,
              };
            }
          }
          break;
        }
        case 'response.completed': {
          sawCompleted = true;
          const payload = (event.response ?? {}) as Record<string, unknown>;
          if (Array.isArray(payload.output)) {
            for (const item of payload.output) if (item?.type === 'reasoning') yield* finishReasoningItem(item);
          }
          if (reasoningOpen) {
            reasoningOpen = false;
            yield { type: 'thinking_stop' };
          }
          for (const buffer of toolByCallId.values()) {
            if (buffer.started && !buffer.stopped) {
              buffer.stopped = true;
              yield {
                type: 'tool_use_stop',
                toolCallId: buffer.callId,
                toolName: buffer.toolName,
                toolInput: buffer.args,
              };
            }
          }
          const usage = (payload.usage ?? null) as Record<string, unknown> | null;
          if (usage && typeof usage === 'object') {
            const inputTokens = numberOrUndefined(usage.input_tokens);
            const outputTokens = numberOrUndefined(usage.output_tokens);
            const cached = numberOrUndefined(
              (usage.input_tokens_details as { cached_tokens?: unknown } | undefined)?.cached_tokens,
            );
            const reasoning = numberOrUndefined(
              (usage.output_tokens_details as { reasoning_tokens?: unknown } | undefined)
                ?.reasoning_tokens,
            );
            // One HTTP request per streamResponse call: tokensIn is this
            // request's context occupancy (the latest request wins in the
            // turn fold); billing accumulates each request through the
            // registry, so a tool-loop turn totals every request.
            yield {
              type: 'usage_update',
              ...(inputTokens !== undefined ? { tokensIn: inputTokens } : {}),
              ...(outputTokens !== undefined ? { tokensOut: outputTokens } : {}),
              ...(cached !== undefined ? { tokensCacheRead: cached } : {}),
              ...(reasoning !== undefined ? { thinkingTokens: reasoning } : {}),
            };
          }
          yield {
            type: 'complete',
            finishReason: toolByCallId.size > 0 ? 'tool_use' : 'stop',
          };
          return;
        }
        case 'response.incomplete': {
          sawError = true;
          const payload = (event.response ?? {}) as Record<string, unknown>;
          const details = (payload.incomplete_details ?? {}) as Record<string, unknown>;
          const reason = stringOrUndefined(details.reason) ?? 'unknown reason';
          yield {
            type: 'error',
            error: `ChatGPT response was incomplete (${reason}).`,
          };
          return;
        }
        case 'response.failed': {
          sawError = true;
          const payload = (event.response ?? {}) as Record<string, unknown>;
          const err = (payload.error ?? {}) as Record<string, unknown>;
          const failure = describeChatgptDirectFailure({
            code: stringOrUndefined(err.code),
            message: stringOrUndefined(err.message),
            param: stringOrUndefined(err.param),
          });
          providerLog.warn(
            {
              provider: 'codex-auth',
              code: stringOrUndefined(err.code),
              param: stringOrUndefined(err.param),
            },
            'Direct ChatGPT response failed',
          );
          yield { type: 'error', error: failure.message, errorTransient: failure.transient };
          return;
        }
        case 'error': {
          sawError = true;
          const nested =
            event.error && typeof event.error === 'object'
              ? (event.error as Record<string, unknown>)
              : event;
          const failure = describeChatgptDirectFailure({
            code: stringOrUndefined(nested.code),
            message: stringOrUndefined(nested.message),
            param: stringOrUndefined(nested.param),
          });
          yield { type: 'error', error: failure.message, errorTransient: failure.transient };
          return;
        }
        default:
          break;
      }
    }
  } catch (error: unknown) {
    if (request.signal?.aborted) return;
    providerLog.warn(
      { provider: 'codex-auth', error: error instanceof Error ? error.message : String(error) },
      'Direct ChatGPT stream was interrupted',
    );
    yield {
      type: 'error',
      error: `ChatGPT stream was interrupted: ${error instanceof Error ? error.message : String(error)}`,
      errorTransient: true,
    };
    return;
  }

  if (request.signal?.aborted) return;
  if (!sawCompleted && !sawError) {
    yield {
      type: 'error',
      error: 'ChatGPT stream ended before response.completed.',
      errorTransient: true,
    };
  }
}
