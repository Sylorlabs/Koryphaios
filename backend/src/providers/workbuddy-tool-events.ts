// WorkBuddy runs its own tools, so each call is one `tool_executed` report. The
// name and arguments arrive on `tool_call` and its progress updates; the update
// that completes the call usually carries neither.

import type { ProviderEvent } from './types';
import { recordedToolIdentity, recordedToolName } from './recorded-tool';

interface PendingCall {
  name?: string;
  title?: string;
  input?: Record<string, unknown>;
}

/** One tracker per turn. Feed it every `tool_call` and `tool_call_update`. */
export function workBuddyToolTracker() {
  const calls = new Map<string, PendingCall>();
  return (update: Record<string, unknown>, output: string): ProviderEvent[] => {
    const id = typeof update.toolCallId === 'string' ? update.toolCallId : '';
    const started = update.sessionUpdate === 'tool_call' && !calls.has(id);
    const call = calls.get(id) ?? {};
    const meta = update._meta as Record<string, unknown> | undefined;
    // `title` is display text ("Read /a/file"); it is only the last resort.
    call.name =
      recordedToolName({ toolName: meta?.['codebuddy.ai/toolName'], name: update.toolName }) ??
      call.name;
    if (typeof update.title === 'string') call.title = update.title;
    const input = update.rawInput ?? update.input;
    if (input && typeof input === 'object' && Object.keys(input).length > 0)
      call.input = input as Record<string, unknown>;

    if (update.status !== 'completed' && update.status !== 'failed') {
      calls.set(id, call);
      return started ? [{ type: 'thinking_stop' }] : [];
    }
    calls.delete(id);
    const tool = recordedToolIdentity(call.name ?? call.title, call.input ?? {});
    return [
      {
        type: 'tool_executed',
        toolCallId: id,
        toolName: tool.name ?? 'tool',
        toolInput: JSON.stringify(tool.input),
        toolOutput: output,
        isError: update.status === 'failed',
      },
    ];
  };
}
