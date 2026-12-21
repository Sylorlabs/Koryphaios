// Shared ACP prompt-turn pump: consumes session/update events from an
// AcpClient and maps them onto Koryphaios ProviderEvents. Transport and session
// setup stay with the provider; this module owns only the live turn loop.

import { idleTurnTimeout, type TurnTimeout } from '../../runtime/user-wait';
import { providerLog } from '../../logger';
import {
  codeModeToolDisplay,
  recordedToolIdentity,
  recordedToolName,
  recordedToolOutput,
} from '../recorded-tool';
import { safeProviderDiagnostic, safeProviderFailureMessage } from '../provider-diagnostics';
import type { ProviderEvent } from '../types';
import type { AcpClient } from './client';
import type { AcpPromptBlock, AcpSessionEvent } from './protocol';

/** No ACP event for this long ends a turn; any event restarts the clock. */
export const ACP_TURN_IDLE_TIMEOUT_MS = 300_000;

export interface StreamAcpTurnOptions {
  client: AcpClient;
  /** ACP session id returned by session/new. */
  sessionId: string;
  promptBlocks: AcpPromptBlock[];
  /** Koryphaios session id used by the user-wait clock diagnostics. */
  korySessionId?: string;
  signal?: AbortSignal;
  providerName: string;
  label: string;
  idleTimeoutMs?: number;
  /** Grace after session/cancel before the wedged agent process is closed. */
  cancelDisconnectMs?: number;
}

/** Send one prompt and yield live provider events until the ACP turn settles. */
export async function* streamAcpTurn(opts: StreamAcpTurnOptions): AsyncGenerator<ProviderEvent> {
  const queue: ProviderEvent[] = [];
  let resolveWaiter: (() => void) | null = null;
  const wake = () => {
    resolveWaiter?.();
    resolveWaiter = null;
  };
  const pendingToolCalls = new Map<string, { name: string; rawInput?: Record<string, unknown> }>();
  // Devin reports one inference request's usage twice back-to-back: the second
  // frame only adds `subagent_context` to `_meta`. Exact consecutive duplicates
  // are dropped so they neither spam the meter nor double-count billing. Two
  // genuinely identical requests in a row would collapse into one sample — a
  // bounded undercount accepted over the certain double count.
  const billingSamples: NonNullable<ProviderEvent['billingUsageSamples']> = [];
  let lastUsageKey: string | undefined;
  let sawContent = false;
  let sawThinking = false;
  let acpStopReason: string | undefined;
  let promptError: string | undefined;
  let promptDone = false;

  let idleClock: TurnTimeout | undefined;

  const onSessionEvent = (event: AcpSessionEvent) => {
    idleClock?.reset();
    switch (event.type) {
      case 'agent_message_chunk':
        sawContent = true;
        queue.push({ type: 'content_delta', content: event.text });
        break;
      case 'agent_thought_chunk':
        sawThinking = true;
        queue.push({ type: 'thinking_delta', thinking: event.text });
        break;
      case 'tool_call':
        // Reasoning has ended and a tool call started; the completed call is
        // reported later, after the CLI has run it.
        queue.push({ type: 'thinking_stop' });
        pendingToolCalls.set(event.toolCallId, { name: event.name, rawInput: event.rawInput });
        break;
      case 'tool_call_update': {
        const status = event.status ?? '';
        const pending = pendingToolCalls.get(event.toolCallId);
        const name = event.name ?? pending?.name ?? '';
        // The completing update may omit arguments sent earlier.
        const rawInput = event.rawInput ?? pending?.rawInput;
        if (status !== 'completed' && status !== 'failed') {
          if (pending) pendingToolCalls.set(event.toolCallId, { name, rawInput });
          break;
        }
        pendingToolCalls.delete(event.toolCallId);
        const unwrapped = codeModeToolDisplay(name, rawInput, event.rawOutput);
        if (unwrapped) {
          for (const shown of unwrapped) {
            queue.push({
              type: 'tool_executed',
              toolCallId: `${event.toolCallId}:${shown.name}`,
              toolName: shown.name,
              toolInput: safeJson(shown.input),
              toolOutput: (shown.output ?? recordedToolOutput(extractOutput(event))).slice(0, 8_000),
              isError: status === 'failed' || shown.isError === true,
            });
          }
          break;
        }
        const tool = recordedToolIdentity(recordedToolName({ name }) ?? name, rawInput ?? {});
        queue.push({
          type: 'tool_executed',
          toolCallId: event.toolCallId,
          toolName: tool.name,
          toolInput: safeJson(tool.input),
          toolOutput: recordedToolOutput(extractOutput(event)).slice(0, 8_000),
          isError: status === 'failed',
        });
        break;
      }
      case 'usage_update': {
        const usageKey = `${event.used ?? ''}:${event.inputTokens ?? ''}:${event.outputTokens ?? ''}`;
        if (usageKey === lastUsageKey) break;
        lastUsageKey = usageKey;
        // Each usage_update is one inference request. Accumulated per-request
        // input/output give billing the same evidence print mode extracts from
        // the ATIF export; the registry bills samples instead of aggregates
        // when they are present. `used` stays the occupancy gauge.
        if (typeof event.inputTokens === 'number' || typeof event.outputTokens === 'number') {
          billingSamples.push({
            tokensIn: event.inputTokens ?? 0,
            tokensOut: event.outputTokens ?? 0,
          });
        }
        queue.push({
          type: 'usage_update',
          tokensIn: event.used,
          tokensOut: event.outputTokens,
          usagePrecision: 'provider-reported',
          estimated: false,
          ...(billingSamples.length > 0
            ? { billingUsageSamples: billingSamples.map((sample) => ({ ...sample })) }
            : {}),
        });
        break;
      }
      default:
        break;
    }
    wake();
  };

  if (opts.signal?.aborted) return;

  const promptPromise = opts.client
    .prompt(opts.sessionId, opts.promptBlocks, onSessionEvent)
    .then((result) => {
      acpStopReason = result.stopReason;
    })
    .catch((err) => {
      promptError = safeProviderFailureMessage(
        opts.providerName,
        safeProviderDiagnostic(
          opts.providerName,
          'stream',
          err instanceof Error ? err.message : String(err),
        ),
      );
    })
    .finally(() => {
      promptDone = true;
      wake();
    });

  const onAbort = () => {
    opts.client.cancel(opts.sessionId);
    // cancellation is cooperative. If the agent never answers it, a user stop
    // must still end the transport instead of waiting forever on promptPromise.
    const killer = setTimeout(() => void opts.client.disconnect(), opts.cancelDisconnectMs ?? 5_000);
    killer.unref?.();
    wake();
  };
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  // The abort may already have happened while handshake/session setup was in
  // progress. In that case there is no future event to wake the listener, so
  // run the same cancellation path synchronously.
  if (opts.signal?.aborted) onAbort();

  const endTurn = (reason: string) => {
    providerLog.warn(
      { provider: opts.providerName, reason },
      `${opts.label} turn timed out — cancelling`,
    );
    opts.client.cancel(opts.sessionId);
    const killer = setTimeout(() => void opts.client.disconnect(), 5_000);
    killer.unref?.();
    wake();
  };
  const timeout = idleTurnTimeout(
    opts.korySessionId,
    opts.idleTimeoutMs ?? ACP_TURN_IDLE_TIMEOUT_MS,
    () => endTurn('idle'),
    { deferWhile: () => pendingToolCalls.size > 0 },
  );
  idleClock = timeout;

  try {
    while (true) {
      while (queue.length > 0) {
        if (opts.signal?.aborted) break;
        yield queue.shift()!;
      }
      if (opts.signal?.aborted) break;
      if (promptDone && queue.length === 0) break;
      await new Promise<void>((resolve) => {
        resolveWaiter = resolve;
        setTimeout(resolve, 100);
      });
    }
    while (queue.length > 0) yield queue.shift()!;
  } finally {
    timeout.clear();
    opts.signal?.removeEventListener('abort', onAbort);
  }

  await promptPromise;

  if (opts.signal?.aborted) return;

  if (promptError) {
    yield { type: 'error', error: promptError };
    return;
  }
  if (!sawContent && !sawThinking) {
    const diagnostic = safeProviderDiagnostic(
      opts.providerName,
      'spawn',
      `Turn ended with stopReason=${acpStopReason ?? 'unknown'} and no content`,
    );
    yield { type: 'error', error: safeProviderFailureMessage(opts.providerName, diagnostic) };
    return;
  }
  yield {
    type: 'complete',
    finishReason: acpStopReason === 'max_tokens' ? 'max_tokens' : 'end_turn',
  };
}

function extractOutput(event: {
  content?: Array<{ type: string; content?: { type: string; text?: string } }>;
  rawOutput?: unknown;
}): string {
  const parts: string[] = [];
  for (const entry of event.content ?? []) {
    const text = entry.content?.text;
    if (typeof text === 'string' && text) parts.push(text);
  }
  if (parts.length > 0) return parts.join('\n');
  if (event.rawOutput === undefined) return '';
  return typeof event.rawOutput === 'string' ? event.rawOutput : safeJson(event.rawOutput);
}

function safeJson(value: unknown): string {
  if (value === undefined) return '{}';
  try {
    return JSON.stringify(value).slice(0, 32_000);
  } catch {
    return '{}';
  }
}
