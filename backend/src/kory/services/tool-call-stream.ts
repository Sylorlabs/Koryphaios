import { normalizeToolArguments } from '../../providers/tool-arguments';
import { toolContinuation, type ProviderEvent, type ProviderToolCall } from '../../providers/types';

import type { InternalMessage } from './TurnRuntime.types';

const MAX_ARGUMENT_CHARS = 1_048_576;

interface PendingCall {
  id: string;
  name: string;
  input: string;
  truncated: boolean;
}

export interface RejectedToolCall {
  id: string;
  name: string;
  position: number;
  error: string;
  [toolContinuation]?: ProviderToolCall[typeof toolContinuation];
}

export type ToolCallOutcome = { call: ProviderToolCall } | RejectedToolCall;
type ToolEventSink = (
  type: 'stream.tool_call' | 'stream.tool_result' | 'system.notification',
  payload: Record<string, unknown>,
) => void;

export class ToolRepairExhausted extends Error {
  constructor() {
    super(
      'The provider sent invalid tool arguments. No rejected call ran. Please retry the request.',
    );
  }
}

/** Keep protocol order and pair errors with their original calls. Placeholder
 * calls exist in the conversation only and never enter the execution list. */
export function appendToolExchange(
  messages: InternalMessage[],
  assistant: InternalMessage,
  completed: ProviderToolCall[],
  rejected: RejectedToolCall[] = [],
): void {
  const calls = completed.map((call) => ({ ...call }));
  for (const failure of rejected) {
    const token = failure[toolContinuation];
    calls.splice(failure.position, 0, {
      id: failure.id,
      name: failure.name,
      input: {},
      ...(token && { [toolContinuation]: token }),
    });
  }
  messages.push({ ...assistant, tool_calls: calls.length ? calls : undefined });
  for (const { id, error } of rejected)
    messages.push({ role: 'tool', tool_call_id: id, content: error });
}

/** Assemble the same provider events for a manager, a worker and a critic.
 * A missing continuation ID is unambiguous only with a single pending call.
 * An explicit unknown ID never inherits another call's arguments. */
export class ToolCallStream {
  private readonly pending = new Map<string, PendingCall>();
  private readonly used = new Set<string>();
  private suffix = 0;
  private position = 0;
  readonly rejected: RejectedToolCall[] = [];

  start(event: ProviderEvent): ProviderToolCall | undefined {
    const external = event.toolCallId?.trim();
    const name = event.toolName?.trim();
    if (!external || !name) return;
    const overlapping = this.pending.get(external);
    if (overlapping) {
      // Two simultaneous calls with the same ID cannot be disambiguated.
      overlapping.truncated = true;
      return;
    }
    let id = external;
    while (this.used.has(id)) id = external + '#' + ++this.suffix;
    this.used.add(id);
    this.pending.set(external, { id, name, input: '', truncated: false });
    return { id, name, input: {} };
  }

  private resolve(event: ProviderEvent): string | undefined {
    const external = event.toolCallId?.trim();
    return external || (this.pending.size === 1 ? this.pending.keys().next().value : undefined);
  }

  delta(event: ProviderEvent): boolean {
    const id = this.resolve(event);
    const call = id && this.pending.get(id);
    if (!call) return false;
    const fragment = event.toolInput ?? '';
    if (call.input.length + fragment.length > MAX_ARGUMENT_CHARS) {
      call.truncated = true;
      call.input = '';
    }
    if (!call.truncated) call.input += fragment;
    return true;
  }

  stop(event: ProviderEvent): ToolCallOutcome | undefined {
    const key = this.resolve(event);
    if (!key) return;
    const call = this.pending.get(key);
    if (!call) return;
    this.pending.delete(key);
    return this.complete(call, event);
  }

  /** Only a complete, unrepaired JSON object can survive a missing stop. */
  finish(): ToolCallOutcome[] {
    const outcomes = Array.from(this.pending.values(), (call) => this.complete(call));
    this.pending.clear();
    return outcomes;
  }

  /** Only a successful attempt can authorize host work. Executed native
   * receipts belong to the provider and are never in this list. */
  discardAttempt(completed: ProviderToolCall[], agentId: string, emit: ToolEventSink): void {
    const skipped = [...completed, ...this.pending.values()];
    completed.length = 0;
    this.rejected.length = 0;
    this.pending.clear();
    this.position = 0;
    for (const { id, name } of skipped) {
      emit('stream.tool_result', {
        agentId,
        toolResult: {
          callId: id,
          name,
          output: 'Provider attempt ended before execution.',
          isError: true,
          durationMs: 0,
        },
      });
    }
  }

  private complete(call: PendingCall, stop?: ProviderEvent): ToolCallOutcome {
    const { id, name } = call;
    const final = stop?.toolInput ?? '';
    const position = this.position++;
    const token = stop?.[toolContinuation];
    const failed = (reason: string): ToolCallOutcome => {
      const failure: RejectedToolCall = {
        id,
        name,
        position,
        error: 'Skipped ' + name + ' because ' + reason + '. Retry with one complete JSON object.',
        ...(token && { [toolContinuation]: token }),
      };
      this.rejected.push(failure);
      return failure;
    };
    if (call.truncated || final.length > MAX_ARGUMENT_CHARS)
      return failed('its arguments exceeded the limit or its call ID was ambiguous');
    if (!stop && !call.input.trim())
      return failed('its arguments were missing at the end of the stream');
    // Some adapters emit the full object on stop without any delta. Do not
    // replace malformed deltas with an empty placeholder from the gateway.
    let parsed = normalizeToolArguments(call.input);
    if (final.trim() && (!call.input.trim() || !parsed.recovered || parsed.repaired)) {
      const complete = normalizeToolArguments(final);
      if (!call.input.trim() || (complete.recovered && Object.keys(complete.input).length > 0))
        parsed = complete;
    }
    if (!parsed.recovered || (!stop && parsed.repaired))
      return failed('its arguments were incomplete or invalid');
    return {
      call: { id, name, input: parsed.input, ...(token && { [toolContinuation]: token }) },
    };
  }
}

/** Keep private continuation tokens off the wire and close the displayed
 * pending call on invalid input. Only validated calls can reach execution. */
export function recordToolOutcome(
  outcome: ToolCallOutcome,
  agentId: string,
  completed: ProviderToolCall[],
  emit: ToolEventSink,
) {
  if ('error' in outcome) {
    emit('stream.tool_result', {
      agentId,
      toolResult: {
        callId: outcome.id,
        name: outcome.name,
        output: outcome.error,
        isError: true,
        durationMs: 0,
      },
    });
    emit('system.notification', { type: 'warning', message: outcome.error });
    return;
  }
  const { id, name, input } = outcome.call;
  emit('stream.tool_call', { agentId, toolCall: { id, name, input } });
  completed.push(outcome.call);
}
