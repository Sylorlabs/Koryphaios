import { nextStepFromToolCall } from '@koryphaios/shared';
import type { StreamThinkingPayload } from '@koryphaios/shared';
import { nanoid } from 'nanoid';
import { AGENT } from '../../constants';
import { createIdleAbortSignal, mergeAbortSignals } from '../../providers/utils';
import { serverLog } from '../../logger';
import { logBackgroundRegistrationFailure } from '../../security/bash-sandbox';
import { ToolCallStream, recordToolOutcome } from './tool-call-stream';
import { ProviderReplayBlocked, providerStreamFailure } from '../../providers/provider-retry';
import type { ProviderEvent } from '../../providers/types';
import {
  OutputLoopDetector,
  OutputLoopStop,
  type OutputLoopDetection,
} from '../output-loop-detector';
import { TurnOwnershipLostError, TurnStreamFailure } from './TurnRuntime.types';
import { TurnUsageFold } from './turn-usage-fold';
import { ProviderWait, retryScheduledMessage } from './provider-wait';
import {
  hasReasoningUpdate,
  reasoningDeltaMetadata,
  reasoningStopMetadata,
  reasoningTokenCount,
} from './stream-reasoning';
import type {
  CompletedToolCall,
  TurnRuntimeDependencies,
  TurnStreamInput,
  TurnStreamResult,
} from './TurnRuntime.types';

/** Parse a JSON string into an object, tolerating malformed input (returns {}). */
function safeParseJson(s?: string): Record<string, unknown> {
  if (!s) return {};
  try {
    const o = JSON.parse(s);
    return o && typeof o === 'object' && !Array.isArray(o) ? (o as Record<string, unknown>) : {};
  } catch (err: unknown) {
    serverLog.debug(
      { err: err instanceof Error ? err.message : String(err) },
      'Failed to parse JSON string in safeParseJson',
    );
    return {};
  }
}

/**
 * Executes one manager provider stream and assembles its tool requests and usage.
 * The caller retains admission, durable waits, compaction and tool scheduling.
 * This service borrows the exact SessionRun handle for phase writes; it never
 * looks up a replacement handle or treats a UI projection as lifecycle truth.
 * Native tool reports are observations, never requests to execute a tool twice.
 */
export class TurnRuntime {
  constructor(private readonly dependencies: TurnRuntimeDependencies) {}

  async stream(input: TurnStreamInput): Promise<TurnStreamResult> {
    const { request, provider, handle, agentId } = input;
    const { signal, model: modelId } = request;
    const sessionId = handle.sessionId;
    if (request.sessionId !== sessionId)
      throw new Error('Turn stream session does not match its run handle');
    if (signal?.aborted) throw new DOMException('Manager run aborted', 'AbortError');
    const localAbort = new AbortController();
    // Idle timeout (resets on every event) replaces the old hard 10-minute
    // wall-clock cap that cut actively-streaming models mid-generation. A
    // genuinely hung provider is still aborted after the idle window.
    const idle = createIdleAbortSignal(AGENT.LLM_STREAM_TIMEOUT_MS, sessionId);
    const streamSignal = mergeAbortSignals(signal, localAbort.signal, idle.signal);
    const assertActive = () => {
      signal?.throwIfAborted();
      try {
        this.dependencies.assertActive(handle);
      } catch {
        throw new TurnOwnershipLostError();
      }
      streamSignal.throwIfAborted();
    };
    // Each sink is checked separately: a synchronous observer can cancel or
    // replace the owner before the next sink runs.
    const effects: typeof input.effects = {
      emit: (...args) => {
        assertActive();
        input.effects.emit(...args);
      },
      heartbeat: (...args) => {
        assertActive();
        input.effects.heartbeat(...args);
      },
      fileEdit: (...args) => {
        assertActive();
        input.effects.fileEdit(...args);
      },
      usage: (...args) => {
        assertActive();
        input.effects.usage(...args);
      },
      loopDetected: (...args) => {
        assertActive();
        input.effects.loopDetected?.(...args);
      },
    };
    // The stream's main finally is installed only after construction. An
    // early admission timeout/ownership loss or synchronous provider failure
    // must release the already allocated idle clock as well.
    const stream = (() => {
      try {
        assertActive();
        return this.dependencies.providers.executeWithRetry(
          {
            ...request,
            signal: streamSignal,
          },
          provider,
        );
      } catch (error) {
        idle.clear();
        throw error;
      }
    })();
    let assistantContent = '';
    let reasoningContent: string | undefined;
    const toolStream = new ToolCallStream();
    const completedToolCalls: CompletedToolCall[] = [];
    let observedNativeTool = false;
    let tokensIn = 0;
    let tokensOut = 0;
    let cachedInputTokens = 0;
    let cacheWriteInputTokens = 0;
    let nativeToolContextChars = 0;
    let finishReason: ProviderEvent['finishReason'];
    let loopDetected = false;
    const contentLoops = new OutputLoopDetector();
    const thinkingLoops = new OutputLoopDetector();
    let thinkingPhaseAnnounced = false;
    let observedReasoning = false;
    let reportedReasoningTokens: number | undefined;
    let streamingPhaseAnnounced = false;
    const providerWait = new ProviderWait();
    const stopLoop = (detection: OutputLoopDetection) => {
      assertActive();
      loopDetected = true;
      const reason = new OutputLoopStop();
      // Abort this provider even if an optional owner callback is unavailable.
      // Do not await another event: a broken provider may never yield again.
      try {
        effects.loopDetected?.(detection);
      } finally {
        localAbort.abort(reason);
        input.cancel?.(reason);
      }
    };
    let usageKnown = false;
    let unexpectedCacheMissReported = false;
    // True while the turn's occupancy is a cumulative harness total rather
    // than a per-request context snapshot.
    let usageEstimated = false;
    const usageFold = new TurnUsageFold();

    const snapshot = (): TurnStreamResult => ({
      content: assistantContent,
      reasoningContent,
      completedToolCalls: [],
      observedNativeTool,
      loopDetected,
      ...(finishReason ? { finishReason } : {}),
      usage: {
        tokensIn,
        tokensOut,
        cachedInputTokens,
        cacheWriteInputTokens,
        usageKnown,
        estimated: usageEstimated,
        ...(nativeToolContextChars > 0
          ? { nativeToolContextTokens: Math.ceil(nativeToolContextChars / 4) }
          : {}),
      },
    });
    try {
      for await (const event of stream) {
        // On user stop, keep everything accumulated so far — breaking (instead of
        // throwing) lets the partial response flow into `messages` and get
        // persisted. Throwing here erased the user's proof-of-work on Stop.
        if (signal?.aborted) break;
        assertActive();
        // Any event means the producer is alive — push the idle deadline forward
        // so an actively-streaming model is never cut mid-generation.
        idle.reset();
        const progress = providerWait.update(event);
        if (event.type === 'attempt_reset') {
          // The registry is retrying the same provider call after a transient
          // mid-stream failure. Remove only the failed attempt's trailing
          // reasoning/text so the retried response does not duplicate what the
          // user already saw; completed tool activity stays in the transcript.
          assertActive();
          effects.emit('stream.clear_content', { agentId, scope: 'attempt' });
          assistantContent = '';
          reasoningContent = undefined;
          observedReasoning = false;
          thinkingPhaseAnnounced = false;
          reportedReasoningTokens = undefined;
          toolStream.discardAttempt(completedToolCalls, agentId, (type, payload) =>
            effects.emit(type, payload),
          );
          continue;
        }
        if (event.type === 'retry_scheduled') {
          // Retries used to be silent: the registry swallowed the failed attempt,
          // slept, and only spoke again if the next attempt produced an event.
          // Surface the backoff as transcript evidence without churning the
          // durable lifecycle phase for a sub-second provider retry.
          assertActive();
          effects.emit('system.info', { message: retryScheduledMessage(event) });
          continue;
        }
        if (event.type === 'error') {
          observedNativeTool ||= event.toolDispatched === true;
          throw providerStreamFailure(event);
        }
        if (event.type === 'complete') {
          finishReason = event.finishReason;
          continue;
        }
        if (event.type === 'content_delta') {
          const chunk = event.content ?? '';
          const checked = contentLoops.push(chunk);
          const delta = chunk.slice(0, checked.accepted);
          assistantContent += delta;
          // Stream live, token-by-token — so the user sees text appear immediately (no
          // "thinks then dumps" pause) and partial output survives a mid-stream error.
          if (delta) {
            assertActive();
            // Lifecycle phase is a durable transition, not a per-token event.
            // Re-serializing it for every provider chunk made the stream wait
            // behind SQLite/outbox work and amplified latency on fast models.
            if (!streamingPhaseAnnounced) {
              await this.dependencies.lifecycle.phase(handle, 'streaming', 'provider_content');
              streamingPhaseAnnounced = true;
            }
            assertActive();
            effects.heartbeat('streaming');
            effects.emit('stream.delta', {
              agentId,
              content: delta,
              model: modelId,
            });
          }
          if (checked.detection) {
            stopLoop(checked.detection);
            break;
          }
        } else if (event.type === 'thinking_delta') {
          const observedAt = Date.now();
          // Replay the provider bytes, independently of display loop clipping.
          if (event.thinking !== undefined && event.reasoningKind !== 'summary')
            reasoningContent = (reasoningContent ?? '') + event.thinking;
          const checked = thinkingLoops.push(event.thinking ?? '');
          if (hasReasoningUpdate(event)) {
            observedReasoning = true;
            assertActive();
            if (!thinkingPhaseAnnounced) {
              await this.dependencies.lifecycle.phase(handle, 'thinking', 'provider_reasoning');
              // A status change is a durable transition, not a per-token event —
              // just like the lifecycle phase above. Re-emitting it for every
              // reasoning chunk produced ~95k identical rows in one run, flooded
              // WS broadcasts, and starved /api/health under load.
              effects.emit('agent.status', {
                agentId,
                status: 'thinking',
                detail: 'Provider reported reasoning activity',
              });
              thinkingPhaseAnnounced = true;
            }
            assertActive();
            effects.heartbeat('thinking');
            effects.emit('stream.thinking', {
              agentId,
              thinking: (event.thinking ?? '').slice(0, checked.accepted),
              ...reasoningDeltaMetadata(event, observedAt),
            } satisfies StreamThinkingPayload);
          }
          if (checked.detection) {
            stopLoop(checked.detection);
            break;
          }
        } else if (event.type === 'waiting') {
          // This is an in-flight provider queue. The stream and run stay live.
          assertActive();
          if (progress?.status === 'waiting') {
            effects.heartbeat('waiting');
            effects.emit('agent.status', { agentId, ...progress });
          }
        } else if (event.type === 'file_edit') {
          // Agentic provider (claude-code) already wrote the file — surface it in the live
          // diff preview (it's done, not a tool for us to execute).
          if (event.filePath) {
            observedNativeTool = true;
            effects.fileEdit(
              event.filePath,
              event.fileContent ?? '',
              event.fileOperation ?? 'edit',
              event.fileOldContent,
            );
            // Archive a bounded, redacted edit preview for later identification.
            assertActive();
            await this.dependencies.archive
              ?.record(
                sessionId,
                'file_edit',
                `${event.fileOperation ?? 'edit'} ${event.filePath}`,
                event.fileContent ?? '',
                false,
                undefined,
                this.dependencies.lifecycle.runRef(handle),
                input.messageId,
              )
              .catch(() => serverLog.warn({ sessionId }, 'Could not archive native file edit'));
            assertActive();
          }
        } else if (
          event.type === 'tool_executed' &&
          nextStepFromToolCall(event.toolName ?? '', safeParseJson(event.toolInput))
        ) {
          // The bridge host already recorded this call into the turn (see
          // recordBridgeNextStep); the provider's report would repeat the row.
          observedNativeTool = true;
        } else if (event.type === 'tool_executed') {
          observedNativeTool = true;
          // These bytes are inspectable evidence, so categorize them as Tools
          // instead of letting all CLI tool traffic fall into harness overhead.
          nativeToolContextChars +=
            (event.toolName?.length ?? 0) +
            (event.toolInput?.length ?? 0) +
            (event.toolOutput?.length ?? 0);
          const bridgeEcho = this.dependencies.consumeBridgeToolEcho?.(
            sessionId,
            event.toolName ?? '',
            event.toolInput,
            event.toolOutput,
          );
          if (bridgeEcho?.emitted) {
            // The MCP bridge already streamed live stream.tool_call and
            // stream.tool_result (with host-measured durationMs) for this call.
            continue;
          }
          assertActive();
          await this.dependencies.lifecycle.phase(handle, 'tool_calling', 'provider_tool');
          assertActive();
          // Agentic provider already ran a non-file tool — surface it in the tool feed.
          const callId = `agent-${nanoid(8)}`;
          // CLI-native background command (Claude Code's Bash run_in_background):
          // register it so the background-terminals UI tracks it with live logs.
          const bgMatch =
            /running in background with ID:\s*(\S+?)\.[\s\S]*?written to:\s*(\S+?\.output)/i.exec(
              event.toolOutput ?? '',
            );
          if (bgMatch) {
            let bgCommand = event.toolName ?? 'background command';
            try {
              const input = JSON.parse(event.toolInput ?? '{}') as { command?: string };
              if (input.command) bgCommand = input.command;
            } catch (err: unknown) {
              logBackgroundRegistrationFailure({
                cwd: request.workingDirectory,
                error: err,
                phase: 'input_invalid',
                sessionId,
                toolCallId: callId,
              });
            }
            assertActive();
            void this.dependencies.processes
              .registerExternal({
                name: `cli:${bgMatch[1]}`,
                command: bgCommand,
                sessionId,
                outputFile: bgMatch[2],
              })
              .catch((err: unknown) => {
                // Background process registration is fire-and-forget — the command
                // is already running; failure to track it doesn't affect the user.
                logBackgroundRegistrationFailure({
                  command: bgCommand,
                  cwd: request.workingDirectory,
                  error: err,
                  phase: 'registration_failed',
                  sessionId,
                  toolCallId: callId,
                });
              });
          }
          assertActive();
          const agenticArchiveId = await this.dependencies.archive
            ?.record(
              sessionId,
              'tool_result',
              `${event.toolName || 'Tool name unavailable'} ${(event.toolInput ?? '').slice(0, 140)}`,
              event.toolOutput ?? '',
              event.isError === true,
              event.toolInput,
              this.dependencies.lifecycle.runRef(handle),
              input.messageId,
            )
            .catch(() => serverLog.warn({ sessionId }, 'Could not archive native tool result'));
          assertActive();
          effects.emit('stream.tool_call', {
            agentId,
            sourceProvider: provider,
            toolCall: {
              id: callId,
              name: event.toolName ?? '',
              input: safeParseJson(event.toolInput),
            },
          });
          const resolvedDurationMs =
            typeof event.durationMs === 'number' &&
            Number.isFinite(event.durationMs) &&
            event.durationMs > 0
              ? Math.round(event.durationMs)
              : typeof bridgeEcho?.durationMs === 'number' &&
                  Number.isFinite(bridgeEcho.durationMs) &&
                  bridgeEcho.durationMs > 0
                ? Math.round(bridgeEcho.durationMs)
                : 0;
          effects.heartbeat('tool_calling');
          effects.emit('stream.tool_result', {
            agentId,
            sourceProvider: provider,
            toolResult: {
              callId,
              name: event.toolName ?? '',
              output: event.toolOutput ?? '',
              isError: event.isError === true,
              durationMs: resolvedDurationMs,
              ...(agenticArchiveId ? { archiveId: agenticArchiveId } : {}),
            },
          });
        } else if (event.type === 'thinking_stop') {
          // Reasoning ended at the provider; the next visible action may be a
          // tool call that the CLI only reports after running it. Close the
          // reasoning part now so its duration is not the tool's duration.
          assertActive();
          observedReasoning ||= typeof event.durationMs === 'number' && event.durationMs > 0;
          thinkingPhaseAnnounced = false;
          effects.emit('stream.thinking_stop', {
            agentId,
            ...reasoningStopMetadata(event, Date.now()),
          });
        } else if (event.type === 'usage_update') {
          reportedReasoningTokens =
            reasoningTokenCount(event.thinkingTokens) ?? reportedReasoningTokens;
          // Cached prompt tokens still occupy the context window, and a CLI
          // turn is many internal requests: the fold keeps the latest
          // per-request snapshot and lets a cumulative receipt stand in only
          // when no snapshot exists (flagged estimated). See turn-usage-fold.ts.
          usageFold.apply(event);
          ({ tokensIn, tokensOut, cachedInputTokens, cacheWriteInputTokens, usageKnown } =
            usageFold);
          usageEstimated = usageFold.estimated;
          if (event.cacheUnexpectedMiss === true && !unexpectedCacheMissReported) {
            unexpectedCacheMissReported = true;
            const lane =
              event.cacheLaneKind && event.cacheLaneKind !== 'default'
                ? `${event.cacheLaneKind} `
                : '';
            effects.emit('system.notification', {
              type: 'warning',
              message: `Prompt cache expected the ${lane}lane to be warm, but the provider reported ${Math.max(0, event.tokensCacheWrite ?? 0).toLocaleString()} cache-write tokens with zero cache reads. Kory recorded this as a provider-side cache miss.`,
            });
          }
          effects.usage({
            tokensIn,
            tokensOut,
            cachedInputTokens,
            cacheWriteInputTokens,
            usageKnown,
            estimated: usageEstimated,
            ...(nativeToolContextChars > 0
              ? { nativeToolContextTokens: Math.ceil(nativeToolContextChars / 4) }
              : {}),
          });
        } else if (event.type === 'tool_use_start') {
          const toolCall = toolStream.start(event);
          if (!toolCall) {
            serverLog.warn(
              { agentId },
              'Ignoring a provider tool start without a unique id and name',
            );
            continue;
          }
          assertActive();
          await this.dependencies.lifecycle.phase(handle, 'tool_calling', 'tool_requested');
          assertActive();
          effects.heartbeat('tool_calling');
          effects.emit('stream.tool_call', { agentId, toolCall });
        } else if (event.type === 'tool_use_delta') {
          if (!toolStream.delta(event))
            serverLog.warn({ agentId }, 'Ignoring unmatched provider tool arguments');
        } else if (event.type === 'tool_use_stop') {
          const outcome = toolStream.stop(event);
          if (outcome) {
            recordToolOutcome(outcome, agentId, completedToolCalls, (type, payload) =>
              effects.emit(type, payload),
            );
            assertActive();
          } else {
            serverLog.warn({ agentId }, 'Ignoring an unmatched provider tool stop');
          }
        }
      }
      if (!signal?.aborted && !loopDetected && reportedReasoningTokens !== undefined) {
        effects.emit('stream.thinking_usage', {
          agentId,
          thinkingTokens: reportedReasoningTokens,
          ...(!observedReasoning && { standalone: true as const }),
        });
      }
      if (!signal?.aborted && !loopDetected) {
        assertActive();
        const detection = contentLoops.finish() ?? thinkingLoops.finish();
        if (detection) stopLoop(detection);
      }
      if (!signal?.aborted && !loopDetected) {
        for (const outcome of toolStream.finish()) {
          assertActive();
          recordToolOutcome(outcome, agentId, completedToolCalls, (type, payload) =>
            effects.emit(type, payload),
          );
        }
      }
    } catch (err) {
      if (!signal?.aborted && !loopDetected) {
        if (err instanceof TurnOwnershipLostError) throw err;
        throw new TurnStreamFailure(
          err instanceof Error ? err.message : 'Provider stream failed',
          snapshot(),
          err instanceof ProviderReplayBlocked,
        );
      }
    } finally {
      idle.clear();
    }

    // A user Stop preserves evidence but never releases pending tool work.
    if (signal?.aborted || loopDetected) return snapshot();
    assertActive();
    return {
      ...snapshot(),
      completedToolCalls,
      ...(toolStream.rejected.length && { rejectedToolCalls: toolStream.rejected }),
    };
  }
}
