// Shared ACP prompt-turn pump: consumes session/update events from an
// AcpClient and maps them onto Koryphaios ProviderEvents. Transport and session
// setup stay with the provider; this module owns only the live turn loop.

import { laneRun, laneWrap } from '../../runtime/lanes';
import { idleTurnTimeout, turnTimeout, type TurnTimeout } from '../../runtime/user-wait';
import { providerLog } from '../../logger';
import { codeModeToolDisplay, recordedToolIdentity, recordedToolName } from '../recorded-tool';
import { safeProviderDiagnostic, safeProviderFailureMessage } from '../provider-diagnostics';
import type { ProviderEvent } from '../types';
import type { AcpClient } from './client';
import type { AcpPromptBlock, AcpSessionEvent } from './protocol';
import { acpToolOutput } from './tool-output';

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
  /** Show one waiting status per quiet stretch, independent of the idle deadline. */
  waitingDelayMs?: number;
  /** Grace after session/cancel before the wedged agent process is closed. */
  cancelDisconnectMs?: number;
}

const TOOL_NAME_BY_KIND = new Map([
  ['read', 'read_file'],
  ['edit', 'edit_file'],
  ['delete', 'delete_file'],
  ['move', 'move_file'],
  ['search', 'search'],
  ['execute', 'run_command'],
  ['fetch', 'web_fetch'],
]);

type ToolCallEvidence = Pick<
  Extract<AcpSessionEvent, { type: 'tool_call_update' }>,
  'name' | 'kind' | 'rawInput' | 'locations' | 'content' | 'rawOutput'
>;

/** Send one prompt and yield live provider events until the ACP turn settles. */
export async function* streamAcpTurn(opts: StreamAcpTurnOptions): AsyncGenerator<ProviderEvent> {
  const queue: ProviderEvent[] = [];
  let resolveWaiter: (() => void) | null = null;
  const wake = () => {
    resolveWaiter?.();
    resolveWaiter = null;
  };
  const pendingToolCalls = new Map<string, ToolCallEvidence>();
  const finishedToolCalls = new Set<string>();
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
  let waitingClock: TurnTimeout | undefined;
  let disconnectClock: TurnTimeout | undefined;
  const clearWaiting = () => {
    waitingClock?.clear();
    waitingClock = undefined;
  };

  const onSessionEvent = (event: AcpSessionEvent) => {
    idleClock?.reset();
    waitingClock?.reset();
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
      case 'tool_call_update': {
        const { toolCallId, status } = event;
        if (finishedToolCalls.has(toolCallId)) break;
        const pending = pendingToolCalls.get(toolCallId);
        if (event.type === 'tool_call' && !pending) queue.push({ type: 'thinking_stop' });
        // ACP sends partial updates. A terminal update may contain only status
        // and output, so carry forward fields from the initial notification.
        const name = recordedToolName({ name: event.name }) ?? pending?.name;
        const kind = event.kind ?? pending?.kind;
        const rawInput = { ...pending?.rawInput, ...event.rawInput };
        const locations = event.locations ?? pending?.locations;
        const content = event.content ?? pending?.content;
        const rawOutput = event.rawOutput ?? pending?.rawOutput;
        if (status !== 'completed' && status !== 'failed') {
          pendingToolCalls.set(toolCallId, { name, kind, rawInput, locations, content, rawOutput });
          break;
        }
        pendingToolCalls.delete(toolCallId);
        finishedToolCalls.add(toolCallId);
        const output = acpToolOutput(content, rawOutput);
        const unwrapped = codeModeToolDisplay(name, rawInput, rawOutput);
        if (unwrapped) {
          for (const shown of unwrapped) {
            queue.push({
              type: 'tool_executed',
              toolCallId: `${toolCallId}:${shown.name}`,
              toolName: shown.name,
              toolInput: safeJson(shown.input),
              toolOutput: shown.output ?? output,
              isError: status === 'failed' || shown.isError === true,
            });
          }
          break;
        }
        const tool = recordedToolIdentity(name ?? TOOL_NAME_BY_KIND.get(kind ?? ''), rawInput);
        queue.push({
          type: 'tool_executed',
          toolCallId,
          toolName: tool.name,
          toolInput: safeJson(locations?.length ? { locations, ...tool.input } : tool.input),
          toolOutput: output,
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
      clearWaiting();
      disconnectClock?.clear();
      wake();
    });

  const cancelPrompt = () => {
    clearWaiting();
    if (promptDone || disconnectClock) return;
    // Cancellation is cooperative. Only close a still-wedged transport.
    disconnectClock = turnTimeout(undefined, opts.cancelDisconnectMs ?? 5_000, () => {
      laneRun('acp.cancel-disconnect', () => opts.client.disconnect());
    });
    wake();
    opts.client.cancel(opts.sessionId);
  };
  const onAbort = laneWrap('acp.turn-abort', cancelPrompt);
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
    cancelPrompt();
  };
  const timeout = idleTurnTimeout(
    opts.korySessionId,
    opts.idleTimeoutMs ?? ACP_TURN_IDLE_TIMEOUT_MS,
    () => endTurn('idle'),
    { deferWhile: () => pendingToolCalls.size > 0 },
  );
  idleClock = timeout;
  if (!opts.signal?.aborted) {
    // Use the same paused user-wait clock as the hard idle deadline. A status
    // is local feedback, never an ACP event that can keep the prompt alive.
    waitingClock = turnTimeout(opts.korySessionId, opts.waitingDelayMs ?? 5_000, () => {
      queue.push({
        type: 'waiting',
        waitingReason: pendingToolCalls.size
          ? `${opts.label} is waiting for a tool to finish…`
          : `${opts.label} is waiting for model output…`,
      });
      wake();
    });
  }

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
      });
    }
    while (queue.length > 0) yield queue.shift()!;
  } finally {
    clearWaiting();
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

function safeJson(value: unknown): string {
  if (value === undefined) return '{}';
  try {
    return JSON.stringify(value);
  } catch {
    return '{}';
  }
}
