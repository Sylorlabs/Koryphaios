import { auxiliaryBridgeSessionParent } from './bridge-grant';
import { buildToolProtocol, TOOL_CALL_CLOSE, TOOL_CALL_OPEN } from './text-tool-protocol';
import {
  projectMessagesForProvider,
  type ProviderEvent,
  type ProviderMessage,
  type ProviderToolDef,
  type StreamRequest,
} from './types';

// These clients start a new conversation on every call. Preserve the preceding
// call (including its ID and input) when flattening a tool-result continuation.
// Project before flattening so a dropped call cannot leave an orphaned result.
function history(provider: string, messages: ProviderMessage[]): ProviderMessage[] {
  return projectMessagesForProvider(messages, provider).map((message) => {
    const calls =
      message.tool_calls?.map(({ id, name, input }) =>
        JSON.stringify({ id, tool: name, arguments: input }),
      ) ?? [];
    const content =
      typeof message.content === 'string'
        ? message.content
        : message.content
            .map((block) => {
              if (block.type === 'tool_use')
                return JSON.stringify({
                  id: block.toolCallId,
                  tool: block.toolName,
                  arguments: block.toolInput,
                });
              if (block.type === 'tool_result')
                return JSON.stringify({
                  id: block.toolCallId,
                  result: block.toolOutput,
                  isError: block.isError,
                });
              return block.type === 'image' ? '[image attachment]' : block.text;
            })
            .filter(Boolean)
            .join('\n');
    const result =
      message.role === 'tool' ? `[Tool Result ${message.tool_call_id ?? ''}] ${content}` : content;
    return { ...message, content: [...calls, result].filter(Boolean).join('\n') };
  });
}

// Unlike chat-only transports, a CLI may quote code, report native tool use,
// or terminate unsuccessfully after output. Only a single, complete, marked
// assistant reply can request an action. The host validates the input schema.
function strictCall(text: string, tools: ProviderToolDef[]) {
  const reply = text.trim();
  if (!reply.startsWith(TOOL_CALL_OPEN) || !reply.endsWith(TOOL_CALL_CLOSE)) return;
  try {
    const value = JSON.parse(reply.slice(TOOL_CALL_OPEN.length, -TOOL_CALL_CLOSE.length));
    if (!value || Object.keys(value).length !== 2 || !tools.some((t) => t.name === value.tool))
      return;
    const args = value.arguments;
    if (!args || typeof args !== 'object' || Array.isArray(args)) return;
    return { toolName: value.tool as string, toolInput: JSON.stringify(args) };
  } catch {
    return;
  }
}

export async function* managedTextTurn(
  provider: string,
  request: StreamRequest,
  stream: (turn: StreamRequest) => AsyncGenerator<ProviderEvent>,
): AsyncGenerator<ProviderEvent> {
  if (request.signal?.aborted) return;
  if (request.nativeToolsDisabled || request.capabilityProfile === 'research-only') {
    yield {
      type: 'error',
      error: `${provider} cannot guarantee the required native tool isolation.`,
    };
    return;
  }
  const allowed = request.allowedToolNames && new Set(request.allowedToolNames);
  const tools =
    request.sessionId && request.harnessRole && !auxiliaryBridgeSessionParent(request.sessionId)
      ? (request.tools?.filter((t) => !allowed || allowed.has(t.name)) ?? [])
      : [];
  if (!tools.length) {
    yield* stream({ ...request, tools });
    return;
  }
  const turn = {
    ...request,
    tools,
    systemPrompt: [
      request.systemPrompt,
      buildToolProtocol(tools),
      'Use this reply protocol instead of native actions. Do not run a native tool or delegate through the client.',
    ].join('\n\n'),
    messages: history(provider, request.messages),
  };

  let candidate = '';
  let possible = true;
  let complete: ProviderEvent | undefined;
  for await (const event of stream(turn)) {
    if (request.signal?.aborted) return;
    if (event.type === 'error') {
      yield event;
      return;
    }
    if (event.type === 'complete') {
      if (complete) possible = false;
      complete = event;
      continue;
    }
    if (event.type === 'tool_executed' || event.type === 'file_edit' || complete) possible = false;
    if (event.type === 'content_delta' && possible) {
      candidate += event.content ?? '';
      const start = candidate.trimStart();
      if (
        candidate.length <= 1024 * 1024 &&
        (TOOL_CALL_OPEN.startsWith(start) || start.startsWith(TOOL_CALL_OPEN))
      )
        continue;
      possible = false;
      yield { type: 'content_delta', content: candidate };
      candidate = '';
      continue;
    }
    if (!possible && candidate) {
      yield { type: 'content_delta', content: candidate };
      candidate = '';
    }
    yield event;
  }
  if (request.signal?.aborted || !complete) return;
  const call =
    possible && (complete.finishReason === 'end_turn' || complete.finishReason === 'stop')
      ? strictCall(candidate, tools)
      : undefined;
  if (!call) {
    if (candidate) yield { type: 'content_delta', content: candidate };
    yield complete;
    return;
  }
  const toolCallId = crypto.randomUUID();
  yield { type: 'tool_use_start', toolCallId, toolName: call.toolName };
  yield { type: 'tool_use_delta', toolCallId, ...call };
  yield { type: 'tool_use_stop', toolCallId, ...call };
  yield { ...complete, finishReason: 'tool_use' };
}
