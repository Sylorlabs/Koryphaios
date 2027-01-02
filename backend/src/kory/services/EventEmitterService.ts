/**
 * EventEmitterService
 *
 * Wraps WebSocket event emission logic extracted from KoryManager.
 * This is a thin wrapper that centralizes all event emission calls.
 *
 * Note: This is NOT a standalone service - it requires wsBroker from pubsub.
 */

import { announceProjectName } from './project-coordination';
import type {
  WSMessage,
  WorkerDomain,
  ProviderName,
  StreamUsagePayload,
  ContextBreakdown,
  KoryAskUserPayload,
  KorySkillUse,
  AgentIdentity,
} from '@koryphaios/shared';
import { resolveTrustedContextWindow } from '../../providers';
import { wsBroker } from '../../pubsub';
import { koryLog } from '../../logger';
import { TurnTranscriptRecorder } from './TurnTranscriptRecorder';
import { ToolCallIdentity } from './ToolCallIdentity';

export interface EventEmitterServiceConfig {
  managerAgentId: string;
}

export type WorkflowHookEvent =
  | 'before-tool'
  | 'after-tool'
  | 'before-delegate'
  | 'after-worker'
  | 'before-critic'
  | 'after-critic'
  | 'before-complete';

export interface WorkflowHookDecision {
  decision: 'allow' | 'deny';
  reason?: string;
  evidence?: string[];
}

export type WorkflowHook = (context: {
  event: WorkflowHookEvent;
  sessionId: string;
  data: Record<string, unknown>;
}) => Promise<WorkflowHookDecision | void> | WorkflowHookDecision | void;

/**
 * Centralized event emission service.
 *
 * Extracted from KoryManager to reduce its line count and centralize
 * all WebSocket event emission logic.
 */
export class EventEmitterService {
  private managerAgentId: string;
  private workflowHooks = new Map<WorkflowHookEvent, Set<WorkflowHook>>();
  /** Per-(session, agent) tool call ids. Native ids are evidence; app ids are identity. */
  private readonly toolIds = new ToolCallIdentity();
  /** Allocates each manager turn's message id and folds its parts. Manager-only. */
  readonly transcript: TurnTranscriptRecorder;

  constructor(config: EventEmitterServiceConfig) {
    this.managerAgentId = config.managerAgentId;
    this.transcript = new TurnTranscriptRecorder({
      // A new manager turn starts with no remembered manager tool ids.
      onTurnBegin: (sessionId) => this.toolIds.forget(sessionId, this.managerAgentId),
      onDispose: (sessionId) => this.toolIds.forget(sessionId),
    });
  }

  registerWorkflowHook(event: WorkflowHookEvent, hook: WorkflowHook): () => void {
    const hooks = this.workflowHooks.get(event) ?? new Set<WorkflowHook>();
    hooks.add(hook);
    this.workflowHooks.set(event, hooks);
    return () => hooks.delete(hook);
  }

  async runWorkflowHooks(
    event: WorkflowHookEvent,
    sessionId: string,
    data: Record<string, unknown>,
  ): Promise<WorkflowHookDecision> {
    const evidence: string[] = [];
    for (const hook of this.workflowHooks.get(event) ?? []) {
      const result = await hook({ event, sessionId, data });
      if (!result) continue;
      evidence.push(...(result.evidence ?? []));
      if (result.decision === 'deny') return { ...result, evidence };
    }
    return { decision: 'allow', evidence };
  }

  // ─── Kory Events ─────────────────────────────────────────────────────────────

  emitThought(sessionId: string, phase: string, thought: string): void {
    this.emit(sessionId, 'kory.thought', { thought, phase });
  }

  emitRouting(sessionId: string, domain: WorkerDomain, model: string, provider: string): void {
    this.emit(sessionId, 'kory.routing', {
      domain,
      selectedModel: model,
      selectedProvider: provider,
      reasoning: `Routing to ${model} via ${provider}`,
    });
  }

  /**
   * Skills the turn actually injected into its compiled prompt. This is the
   * only per-turn record of skill use: skills are guidance delivered through
   * the system prompt, so nothing else in the transcript shows them.
   */
  emitSkills(
    sessionId: string,
    skills: readonly KorySkillUse[],
    agentId = this.managerAgentId,
  ): void {
    if (skills.length === 0) return;
    this.emit(sessionId, 'kory.skill', { agentId, skills: [...skills] });
  }

  emitAskUser(sessionId: string, question: string, options: string[], allowOther = true): void {
    this.emit(sessionId, 'kory.ask_user', {
      question,
      options,
      allowOther,
    } satisfies KoryAskUserPayload);
  }

  // ─── Agent Events ────────────────────────────────────────────────────────────

  emitAgentStatus(sessionId: string, agentId: string, status: string, detail?: string): void {
    this.emit(sessionId, 'agent.status', { agentId, status, detail });
  }

  /** `parentAgentId` is the agent that started this one: the manager for a
   *  top-level worker, the delegating worker for a sub-worker, the critic for a
   *  review specialist. The frontend draws the agent tree from it. */
  emitAgentSpawned(
    sessionId: string,
    agent: AgentIdentity,
    task: string,
    parentAgentId?: string,
  ): void {
    announceProjectName(sessionId, agent);
    this.emit(sessionId, 'agent.spawned', {
      agent,
      task,
      ...(parentAgentId ? { parentAgentId } : {}),
    });
  }

  // ─── Stream Events ───────────────────────────────────────────────────────────

  emitStreamDelta(sessionId: string, agentId: string, content: string, model: string): void {
    this.emit(sessionId, 'stream.delta', { agentId, content, model });
  }

  emitStreamComplete(
    sessionId: string,
    agentId: string,
    model: string,
    tokensIn: number,
    tokensOut: number,
  ): void {
    this.emit(sessionId, 'stream.complete', { agentId, model, tokensIn, tokensOut });
  }

  /**
   * The manager's final provider call for a turn has ended. Carries the turn's
   * message id explicitly (stream.* events are stamped by the recorder; this one is not).
   */
  emitTurnProviderCompleted(sessionId: string, messageId: string, runId?: string): void {
    this.emit(sessionId, 'turn.provider_completed', {
      agentId: this.managerAgentId,
      messageId,
      ...(runId ? { runId } : {}),
      completedAt: Date.now(),
    });
  }

  emitStreamClear(sessionId: string, agentId: string): void {
    this.emit(sessionId, 'stream.clear_content', { agentId });
  }

  emitToolCall(
    sessionId: string,
    agentId: string,
    toolCall: { id: string; name: string; input: Record<string, unknown> },
  ): void {
    this.emit(sessionId, 'stream.tool_call', { agentId, toolCall });
  }

  emitToolResult(
    sessionId: string,
    agentId: string,
    toolResult: { id: string; output: string; isError?: boolean },
  ): void {
    this.emit(sessionId, 'stream.tool_result', { agentId, toolResult });
  }

  emitFileEdit(sessionId: string, agentId: string, edit: { path: string; patch: string }): void {
    this.emit(sessionId, 'stream.file_delta', { agentId, ...edit });
  }

  emitFileComplete(
    sessionId: string,
    agentId: string,
    file: { path: string; content: string },
  ): void {
    this.emit(sessionId, 'stream.file_complete', { agentId, ...file });
  }

  // ─── Usage & System Events ───────────────────────────────────────────────────

  emitUsageUpdate(
    sessionId: string,
    agentId: string,
    model: string,
    provider: ProviderName,
    tokensIn: number,
    tokensOut: number,
    usageKnown: boolean,
    breakdown?: ContextBreakdown,
    cachedInputTokens?: number,
    estimated?: boolean,
    cacheWriteInputTokens?: number,
    estimatedCostUsd?: number,
    cacheSavingsUsd?: number,
    /**
     * The window the caller already reconciled occupancy against — the
     * provider-verified window layered with the session context budget. It
     * MUST be passed whenever the caller clamped or priced against an
     * effective window, because re-resolving the bare provider window here
     * would advertise a different denominator than the tokens in this very
     * event: a 200k session budget on a 1M model would report 180k/1M
     * (18%) instead of the real 180k/200k (90%).
     */
    effectiveContext?: {
      contextWindow?: number;
      contextKnown: boolean;
      contextSource?: 'live';
    },
  ): void {
    const context = effectiveContext ?? resolveTrustedContextWindow(model, provider);
    // Defense in depth for the meter: provider totals that exceed the trusted
    // window (Codex cumulative turn totals) are clamped here too, so no
    // caller can render an impossible ratio like 860k / 285k. The manager
    // applies the same clamp before persisting; this keeps the live event
    // consistent with the durable snapshot.
    let used = tokensIn + tokensOut;
    let isEstimated = estimated === true;
    if (
      usageKnown &&
      context.contextKnown &&
      typeof context.contextWindow === 'number' &&
      context.contextWindow > 0 &&
      used > context.contextWindow
    ) {
      used = context.contextWindow;
      isEstimated = true;
    }
    const payload: StreamUsagePayload = {
      agentId,
      model,
      provider,
      tokensIn,
      tokensOut,
      tokensUsed: used,
      usageKnown,
      ...(isEstimated ? { estimated: true } : {}),
      ...(typeof cachedInputTokens === 'number' ? { cachedInputTokens } : {}),
      ...(typeof cacheWriteInputTokens === 'number' ? { cacheWriteInputTokens } : {}),
      ...(typeof estimatedCostUsd === 'number' ? { estimatedCostUsd } : {}),
      ...(typeof cacheSavingsUsd === 'number' ? { cacheSavingsUsd } : {}),
      contextKnown: context.contextKnown,
      ...(context.contextSource ? { contextSource: context.contextSource } : {}),
      ...(context.contextWindow ? { contextWindow: context.contextWindow } : {}),
      ...(breakdown ? { breakdown } : {}),
    };
    this.emit(sessionId, 'stream.usage', payload);
  }

  emitError(sessionId: string, error: string): void {
    this.emit(sessionId, 'system.error', { error });
  }

  emitNotification(sessionId: string, type: 'info' | 'warning' | 'success', message: string): void {
    this.emit(sessionId, 'system.notification', { type, message });
  }

  // ─── Session Events ──────────────────────────────────────────────────────────

  emitSessionChanges(
    sessionId: string,
    changes: Array<{ type: string; path: string; description: string }>,
  ): void {
    this.emit(sessionId, 'session.changes', { changes });
  }

  emitContextDetected(sessionId: string, files: Array<{ path: string; relevance: number }>): void {
    this.emit(sessionId, 'context.detected', { files });
  }

  // ─── Generic Emit ────────────────────────────────────────────────────────────

  /**
   * Emit a WebSocket message to a session.
   * This is the core method all other emit methods use.
   */
  emit(sessionId: string, type: string, payload: WSMessage['payload']): void {
    const timestamp = Date.now();
    // Ids are assigned before the recorder folds the event, so the persisted
    // parts and the live event carry the same app-owned callId.
    const identified = this.withAppToolCallId(sessionId, type, payload);
    const published = this.transcript.observe({
      sessionId,
      type,
      payload: identified,
      timestamp,
      managerAgentId: this.managerAgentId,
    }) as WSMessage['payload'];
    wsBroker.publish('custom', {
      type: type as WSMessage['type'],
      payload: published,
      timestamp,
      sessionId,
      agentId: this.managerAgentId,
    });
  }

  /**
   * Replace a tool call's or result's provider-native id with the app id, keeping
   * the native id as `nativeRef`. Other events pass through unchanged.
   */
  private withAppToolCallId(
    sessionId: string,
    type: string,
    payload: WSMessage['payload'],
  ): WSMessage['payload'] {
    if (type !== 'stream.tool_call' && type !== 'stream.tool_result') return payload;
    if (typeof payload !== 'object' || payload === null) return payload;
    const record = payload as unknown as Record<string, unknown>;
    const agentId = typeof record.agentId === 'string' ? record.agentId : this.managerAgentId;

    if (type === 'stream.tool_call') {
      const call = record.toolCall;
      if (typeof call !== 'object' || call === null) return payload;
      const { appId, nativeRef } = this.toolIds.issueCall(
        sessionId,
        agentId,
        (call as { id?: unknown }).id,
      );
      const toolCall = { ...call, id: appId, ...(nativeRef ? { nativeRef } : {}) };
      return { ...record, toolCall } as unknown as WSMessage['payload'];
    }

    const result = record.toolResult;
    if (typeof result !== 'object' || result === null) return payload;
    const { appId, nativeRef } = this.toolIds.resolveResult(
      sessionId,
      agentId,
      (result as { callId?: unknown }).callId,
    );
    const toolResult = { ...result, callId: appId, ...(nativeRef ? { nativeRef } : {}) };
    return { ...record, toolResult } as unknown as WSMessage['payload'];
  }

  // ─── Logging Utilities ───────────────────────────────────────────────────────

  info(msg: string, meta?: Record<string, unknown>): void {
    koryLog.info(meta, msg);
  }

  warn(msg: string, meta?: Record<string, unknown>): void {
    koryLog.warn(meta, msg);
  }

  debug(msg: string, meta?: Record<string, unknown>): void {
    koryLog.debug(meta, msg);
  }
}

// Singleton instance (for gradual migration)
let globalEmitter: EventEmitterService | null = null;

export function getGlobalEmitter(managerAgentId: string): EventEmitterService {
  if (!globalEmitter) {
    globalEmitter = new EventEmitterService({ managerAgentId });
  }
  return globalEmitter;
}
