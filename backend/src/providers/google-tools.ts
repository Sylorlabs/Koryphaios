import type { Content, Part, FunctionCall } from '@google/genai';
import { createHash } from 'node:crypto';
import {
  toolContinuation,
  type ProviderEvent,
  type ProviderMessage,
  type StreamRequest,
} from './types';

// Function identities must be stable across a whole call/result round trip,
// including long MCP names. Never send a lossy name back to the tool registry.
function wireName(name: string) {
  return /^[a-zA-Z_][a-zA-Z0-9_.:-]{0,63}$/.test(name)
    ? name
    : 'kory_' + createHash('sha256').update(name).digest('hex').slice(0, 48);
}

function contentParts(message: ProviderMessage): Part[] {
  if (typeof message.content === 'string')
    return message.content ? [{ text: message.content }] : [];
  const parts: Part[] = [];
  for (const block of message.content) {
    if (block.type === 'text' && block.text) parts.push({ text: block.text });
    if (block.type === 'image' && block.imageData) {
      parts.push({
        inlineData: { mimeType: block.imageMimeType ?? 'image/png', data: block.imageData },
      });
    }
    if (
      (block.type === 'video' || block.type === 'audio') &&
      block.mediaData &&
      block.mediaMimeType
    ) {
      parts.push({ inlineData: { mimeType: block.mediaMimeType, data: block.mediaData } });
    }
  }
  return parts;
}

function toolResponse(content: ProviderMessage['content']): Record<string, unknown> {
  if (typeof content !== 'string')
    return {
      output: content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('\n'),
    };
  // Kory serializes its receipt as JSON. Raw string output and falsey
  // JSON primitives must also make the trip back to the model.
  try {
    const receipt = JSON.parse(content);
    if (receipt && typeof receipt === 'object' && !Array.isArray(receipt)) {
      if (receipt.isError === true) return { error: receipt.output ?? receipt };
      // Keep Kory bookkeeping (including generated call IDs) off the wire.
      return { output: 'output' in receipt ? receipt.output : receipt };
    }
  } catch {
    /* Plain text output. */
  }
  return { output: content };
}

export function googleToolExchange(provider: string, request: StreamRequest) {
  const names = new Map<string, string>();
  const declarations = (request.tools ?? []).map((tool) => {
    const name = wireName(tool.name);
    if (names.has(name)) throw new Error('Gemini received duplicate tool names.');
    names.set(name, tool.name);
    return { name, description: tool.description, parametersJsonSchema: tool.inputSchema };
  });
  const contents: Content[] = [];
  const calls = new Map<string, { call: FunctionCall; index: number }>();
  let responses: Part[] = [];
  for (const message of request.messages) {
    if (message.role === 'system') continue;
    if (message.role === 'tool') {
      const id = message.tool_call_id;
      const pending = id ? calls.get(id) : undefined;
      if (!id || !pending) throw new Error('Missing Gemini function call for tool result.');
      calls.delete(id);
      const { call, index } = pending;
      responses[index] = {
        functionResponse: {
          name: call.name,
          ...(call.id ? { id: call.id } : {}),
          response: toolResponse(message.content),
        },
      };
      continue;
    }
    if (message.role === 'assistant' && calls.size) throw new Error('Missing Gemini tool result.');
    const parts = contentParts(message);
    for (const tool of message.tool_calls ?? []) {
      if (!tool.id || calls.has(tool.id))
        throw new Error('Missing or duplicate Gemini tool call id.');
      const state = tool[toolContinuation];
      const original =
        state &&
        state.provider === provider &&
        state.model === request.model &&
        state.sessionId === request.sessionId &&
        state.accountId === request.accountId
          ? state
          : undefined;
      const functionCall = {
        name: wireName(tool.name),
        args: tool.input,
        ...(original ? (original.wireId ? { id: original.wireId } : {}) : { id: tool.id }),
      };
      calls.set(tool.id, { call: functionCall, index: calls.size });
      parts.push({
        functionCall,
        ...(original?.thoughtSignature ? { thoughtSignature: original.thoughtSignature } : {}),
      });
    }
    if (parts.length)
      contents.push({ role: message.role === 'assistant' ? 'model' : 'user', parts });
    // Reserve a single response turn directly after the model. Results can
    // arrive out of order and Kory can insert image rows between receipts.
    if (message.tool_calls?.length) {
      responses = [];
      contents.push({ role: 'user', parts: responses });
    }
  }
  if (calls.size) throw new Error('Missing Gemini tool result.');
  const observed = new Set<string>();
  const events = (part: Part): ProviderEvent[] => {
    const call = part.functionCall;
    if (!call) return [];
    const name = call.name && names.get(call.name);
    if (!name) throw new Error('Gemini requested a tool that was not offered for this turn.');
    if (
      call.partialArgs?.length ||
      call.willContinue ||
      (call.args !== undefined &&
        (!call.args || Array.isArray(call.args) || typeof call.args !== 'object'))
    ) {
      throw new Error('Gemini returned incomplete or invalid tool arguments.');
    }
    const wireId = call.id;
    // TurnRuntime trims provider IDs before matching them to argument
    // deltas. Reject an ambiguous batch before handing any calls to Kory.
    if (wireId !== undefined && (typeof wireId !== 'string' || !wireId || wireId.trim() !== wireId))
      throw new Error('Gemini returned an invalid tool call id.');
    const id = wireId || crypto.randomUUID();
    if (observed.has(id)) throw new Error('Gemini repeated a tool call id.');
    observed.add(id);
    return [
      { type: 'tool_use_start', toolCallId: id, toolName: name },
      { type: 'tool_use_delta', toolCallId: id, toolInput: JSON.stringify(call.args ?? {}) },
      {
        type: 'tool_use_stop',
        toolCallId: id,
        [toolContinuation]: {
          provider,
          model: request.model,
          accountId: request.accountId,
          sessionId: request.sessionId,
          wireId,
          thoughtSignature: part.thoughtSignature,
        },
      },
    ];
  };
  return { declarations, contents, events };
}
