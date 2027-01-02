// Transcript parts: the single ordering model for one assistant turn.
// See docs/architecture/transcript-integrity.md (Invariant 1).
//
// reduceTurnParts() is the only code that decides how reasoning, text and tool
// activity are ordered inside an assistant turn. The backend folds manager events
// through it to persist `parts`; the frontend folds the same live events through it.

import { fallbackStepKey, type FallbackHopReason } from '../fallback-chain';

export type ReasoningKind = 'trace' | 'summary';

export type TranscriptPart =
  | {
      kind: 'reasoning';
      text: string;
      startedAt: number;
      endedAt?: number;
      /** Server timestamp of the newest reasoning token. Fold bookkeeping only:
       *  it is dropped when the part closes. An inferred close (the next visible
       *  action) ends here instead of at that action, because a CLI harness
       *  reports a tool call only after running it. */
      lastTokenAt?: number;
      thinkingTokens?: number;
      reasoningKind?: ReasoningKind;
      /** The provider announced a reasoning phase even when it exposed no text. */
      started?: true;
      /** A provider-reported measurement, independent of event delivery time. */
      durationMs?: number;
      /** An open provider snapshot whose actual start time was not observed. */
      active?: true;
      /** The source never recorded how long this took. `startedAt`/`endedAt` then
       *  only order the part; the UI must say "time unknown", never "0.0s". */
      timeUnknown?: true;
      /** Only with `timeUnknown`: how long the whole step that produced this
       *  reasoning took, tools included. The UI labels it as step time. */
      stepMs?: number;
    }
  | { kind: 'text'; text: string; startedAt: number }
  | {
      kind: 'tool';
      callId: string;
      name: string;
      input: Record<string, unknown>;
      startedAt: number;
      output?: string;
      isError?: boolean;
      durationMs?: number;
      endedAt?: number;
      /** Durable context-archive id for this tool output, when archived. */
      archiveId?: string;
      /** Duration not recorded by the source; never render a duration. */
      timeUnknown?: true;
      /** The full conversation of a sub-agent this tool call ran (imported chats). */
      subagent?: SubagentTranscript;
      /** Display-only stand-in for `subagent`. The API strips the transcript
       *  out of the message payload (an imported chat can embed megabytes of
       *  nested turns) and ships this header instead; the client fetches the
       *  transcript on first expand. Never persisted, never produced by the
       *  reducer — set only at the serialization edge. */
      subagentStub?: SubagentStub;
    }
  | {
      /** A visible host notice folded into the turn, e.g. a fallback-chain hop. */
      kind: 'notice';
      tone: 'info' | 'warning';
      text: string;
      startedAt: number;
      commandId?: string;
      fallback?: FallbackNoticeDetail;
    };

/** Structured detail for a fallback-hop notice part. */
export interface FallbackNoticeDetail {
  /** Missing only when an older event did not identify the provider. */
  fromProvider?: string;
  toProvider?: string;
  fromModel: string;
  toModel: string;
  reason: FallbackHopReason;
  stepIndex: number;
}

/**
 * A sub-agent's own conversation, nested under the tool call that started it.
 * Recursive: its assistant parts may contain tool parts with their own `subagent`.
 * A missing `createdAt` means the source recorded no time for that turn.
 */
export interface SubagentTranscript {
  /** Stable id from the source (agent / thread / child session id), when present. */
  agentId?: string;
  /** Display name, e.g. "Explore", "general-purpose", "summarizer". */
  name: string;
  /** The task or prompt the parent handed to the sub-agent. */
  task?: string;
  model?: string;
  provider?: string;
  turns: SubagentTurn[];
}

export type SubagentTurn =
  | { role: 'user'; text: string; createdAt?: number }
  | { role: 'assistant'; parts: TranscriptPart[]; createdAt?: number };

/**
 * Everything the collapsed sub-agent row needs except the transcript itself.
 * `ref` addresses the transcript inside the owning stored message: `path`
 * alternates part indexes and turn indexes, so `[2]` resolves
 * `parts[2].subagent` and `[2, 0, 1]` resolves
 * `parts[2].subagent.turns[0].parts[1].subagent`.
 */
export interface SubagentStub {
  name: string;
  agentId?: string;
  task?: string;
  model?: string;
  provider?: string;
  turnCount: number;
  ref: { messageId: string; path: number[] };
}

export type TurnEvent =
  | {
      type: 'reasoning';
      text: string;
      timestamp: number;
      thinkingTokens?: number;
      reasoningKind?: ReasoningKind;
      timeUnknown?: true;
      started?: true;
      active?: true;
    }
  | {
      /** The provider reported its reasoning block ended. Distinct from an
       *  action: a CLI harness runs its tool before reporting it, so the next
       *  event is too late to time the reasoning. */
      type: 'reasoning_stop';
      timestamp: number;
      /** The source cannot measure this reasoning; render "time unknown". */
      timeUnknown?: true;
      stepMs?: number;
      durationMs?: number;
    }
  | {
      type: 'reasoning_usage';
      timestamp: number;
      thinkingTokens: number;
      standalone?: true;
    }
  | { type: 'text'; text: string; timestamp: number }
  | {
      type: 'tool_call';
      callId: string;
      name: string;
      input: Record<string, unknown>;
      timestamp: number;
      timeUnknown?: true;
    }
  | {
      type: 'tool_result';
      callId: string;
      name: string;
      output: string;
      isError: boolean;
      /** Omitted (or ignored) when `timeUnknown` is set. */
      durationMs?: number;
      /** Durable context-archive id for this tool output, when archived. */
      archiveId?: string;
      timestamp: number;
      timeUnknown?: true;
      subagent?: SubagentTranscript;
    }
  | {
      type: 'clear_text';
      timestamp: number;
      /** `final` removes only text after the last non-text part (a manager
       *  critic-repaired answer); `attempt` removes trailing reasoning and
       *  text so a retried provider attempt does not duplicate its draft. */
      scope?: 'all' | 'final' | 'attempt';
    }
  | { type: 'complete'; timestamp: number }
  | {
      type: 'notice';
      tone: 'info' | 'warning';
      text: string;
      timestamp: number;
      commandId?: string;
      fallback?: FallbackNoticeDetail;
    };

type ReasoningPart = Extract<TranscriptPart, { kind: 'reasoning' }>;
type TextPart = Extract<TranscriptPart, { kind: 'text' }>;
type ToolPart = Extract<TranscriptPart, { kind: 'tool' }>;

function isToolPart(part: TranscriptPart): part is ToolPart {
  return part.kind === 'tool';
}

function isOpenReasoning(part: TranscriptPart): part is ReasoningPart {
  return part.kind === 'reasoning' && part.endedAt === undefined;
}

function hasReasoningEvidence(part: ReasoningPart): boolean {
  return (
    part.text !== '' ||
    part.started === true ||
    part.thinkingTokens !== undefined ||
    part.durationMs !== undefined ||
    part.stepMs !== undefined ||
    (!part.timeUnknown && part.endedAt !== undefined && part.endedAt > part.startedAt)
  );
}

function replaceAt(
  parts: readonly TranscriptPart[],
  index: number,
  part: TranscriptPart,
): TranscriptPart[] {
  const next = parts.slice();
  next[index] = part;
  return next;
}

/**
 * Close every open reasoning part. Returns a new array.
 *
 * An inferred close (`endAtEvent` false) ends each part at its last reasoning
 * token, not at the event that reports the next action: a CLI harness surfaces
 * a tool call only after running it, so the action's timestamp can be minutes
 * past the reasoning. An explicit provider stop (`endAtEvent` true) is evidence
 * about the reasoning block itself and keeps its own timestamp.
 *
 * When a closed reasoning part has zero elapsed milliseconds (`endedAt <= startedAt`),
 * the source delivered the reasoning in a single buffered event/tick rather than
 * measuring a real thinking span; mark it `timeUnknown` so the UI never renders `0.0s`.
 */
function closeOpenReasoning(
  parts: readonly TranscriptPart[],
  timestamp: number,
  timeUnknown = false,
  stepMs?: number,
  endAtEvent = false,
  durationMs?: number,
): TranscriptPart[] {
  return (
    parts
      .map((part) => {
        if (!isOpenReasoning(part)) return part;
        const { lastTokenAt, active: _active, ...open } = part;
        const observedEnd = Math.max(part.startedAt, lastTokenAt ?? part.startedAt);
        const endedAt = endAtEvent ? Math.max(observedEnd, timestamp) : observedEnd;
        const unknown =
          durationMs === undefined &&
          (timeUnknown || part.timeUnknown === true || endedAt <= part.startedAt);
        if (!unknown) delete open.timeUnknown;
        return {
          ...open,
          endedAt,
          ...(unknown ? { timeUnknown: true as const } : {}),
          ...(unknown && stepMs !== undefined ? { stepMs } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
        };
      })
      // An empty delta may seed a clock without reporting any reasoning itself.
      .filter((part) => part.kind !== 'reasoning' || hasReasoningEvidence(part))
  );
}

function maxDefined(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.max(a, b);
}

function appendReasoning(
  parts: readonly TranscriptPart[],
  event: Extract<TurnEvent, { type: 'reasoning' }>,
): TranscriptPart[] {
  const tokens = event.thinkingTokens;
  // An empty delta is still a start marker (e.g. Anthropic `content_block_start`
  // for a thinking block): it stamps `startedAt` before the first real token,
  // so the measured span — and the live timer — starts when thinking began,
  // not at the first token. An explicit phase announcement also establishes
  // that reasoning took place when the provider reports no text or tokens.

  const last = parts[parts.length - 1];
  if (last && isOpenReasoning(last)) {
    const previousKind = last.reasoningKind ?? (last.text ? 'trace' : undefined);
    if (previousKind && event.reasoningKind && previousKind !== event.reasoningKind) {
      return appendReasoning(closeOpenReasoning(parts, event.timestamp), event);
    }
    const merged: ReasoningPart = {
      ...last,
      text: last.text + event.text,
      lastTokenAt: Math.max(last.lastTokenAt ?? last.startedAt, event.timestamp),
    };
    const thinkingTokens = maxDefined(last.thinkingTokens, tokens);
    if (thinkingTokens !== undefined) merged.thinkingTokens = thinkingTokens;
    if (event.timeUnknown) merged.timeUnknown = true;
    if (event.started) merged.started = true;
    if (event.reasoningKind) merged.reasoningKind = event.reasoningKind;
    if (event.active) merged.active = true;
    return replaceAt(parts, parts.length - 1, merged);
  }

  const created: ReasoningPart = {
    kind: 'reasoning',
    text: event.text,
    startedAt: event.timestamp,
    lastTokenAt: event.timestamp,
  };
  if (tokens !== undefined) created.thinkingTokens = tokens;
  if (event.timeUnknown) created.timeUnknown = true;
  if (event.started) created.started = true;
  if (event.reasoningKind) created.reasoningKind = event.reasoningKind;
  if (event.active) created.active = true;
  return [...parts, created];
}

function recordReasoningUsage(
  parts: readonly TranscriptPart[],
  event: Extract<TurnEvent, { type: 'reasoning_usage' }>,
): TranscriptPart[] {
  if (!event.standalone) {
    const index = parts.findLastIndex((part) => part.kind === 'reasoning');
    const part = parts[index];
    if (part?.kind === 'reasoning') {
      return replaceAt(parts, index, {
        ...part,
        thinkingTokens: event.thinkingTokens,
      });
    }
  }
  return [
    ...parts,
    {
      kind: 'reasoning',
      text: '',
      startedAt: event.timestamp,
      endedAt: event.timestamp,
      thinkingTokens: event.thinkingTokens,
      timeUnknown: true,
    },
  ];
}

function appendText(
  parts: readonly TranscriptPart[],
  event: Extract<TurnEvent, { type: 'text' }>,
): TranscriptPart[] {
  if (event.text === '') return parts.slice();

  const closed = closeOpenReasoning(parts, event.timestamp);
  const last = closed[closed.length - 1];
  if (last && last.kind === 'text') {
    const merged: TextPart = { ...last, text: last.text + event.text };
    return replaceAt(closed, closed.length - 1, merged);
  }
  return [...closed, { kind: 'text', text: event.text, startedAt: event.timestamp }];
}

function isPermissionGateBlocked(output?: string): boolean {
  if (!output) return false;
  return /denied by the Kory permission gate|use the supplied kory MCP server/i.test(output);
}

function isKoryBridgeToolCall(name: string, input: Record<string, unknown>): boolean {
  if (/kory__/.test(name)) return true;
  if (!/^(?:call_mcp_tool|mcp_call_tool|invoke_mcp_tool)$/.test(name)) return false;
  const server = input.ServerName ?? input.serverName ?? input.server;
  const tool = input.ToolName ?? input.toolName ?? input.tool;
  return (
    (typeof server === 'string' && server.toLowerCase() === 'kory') ||
    (typeof tool === 'string' && tool.startsWith('kory__'))
  );
}

function applyToolCall(
  parts: readonly TranscriptPart[],
  event: Extract<TurnEvent, { type: 'tool_call' }>,
): TranscriptPart[] {
  const closed = closeOpenReasoning(parts, event.timestamp);
  const index = closed.findIndex((part) => isToolPart(part) && part.callId === event.callId);
  if (index >= 0) {
    const existing = closed[index] as ToolPart;
    const merged: ToolPart = {
      ...existing,
      name: event.name,
      input: { ...existing.input, ...event.input },
    };
    if (event.timeUnknown) merged.timeUnknown = true;
    return replaceAt(closed, index, merged);
  }
  const created: ToolPart = {
    kind: 'tool',
    callId: event.callId,
    name: event.name,
    input: { ...event.input },
    startedAt: event.timestamp,
  };
  if (event.timeUnknown) created.timeUnknown = true;
  const prev = closed[closed.length - 1];
  if (
    prev &&
    isToolPart(prev) &&
    prev.isError === true &&
    isPermissionGateBlocked(prev.output) &&
    isKoryBridgeToolCall(created.name, created.input)
  ) {
    return replaceAt(closed, closed.length - 1, created);
  }
  return [...closed, created];
}

function applyToolResult(
  parts: readonly TranscriptPart[],
  event: Extract<TurnEvent, { type: 'tool_result' }>,
): TranscriptPart[] {
  const result: Partial<
    Pick<
      ToolPart,
      'output' | 'isError' | 'endedAt' | 'durationMs' | 'timeUnknown' | 'subagent' | 'archiveId'
    >
  > = {
    output: event.output,
    isError: event.isError,
    endedAt: event.timestamp,
  };
  if (event.timeUnknown) result.timeUnknown = true;
  else if (event.durationMs !== undefined) result.durationMs = event.durationMs;
  if (event.subagent) result.subagent = event.subagent;
  if (event.archiveId) result.archiveId = event.archiveId;
  const index = parts.findIndex((part) => isToolPart(part) && part.callId === event.callId);
  if (index >= 0) {
    const existing = parts[index] as ToolPart;
    const merged: ToolPart = { ...existing, ...result };
    if (merged.timeUnknown) delete merged.durationMs;
    return replaceAt(parts, index, merged);
  }
  // Orphan result: the call event was never seen (or was dropped). Keep the output
  // visible rather than losing it.
  return [
    ...parts,
    {
      kind: 'tool',
      callId: event.callId,
      name: event.name,
      input: {},
      startedAt: event.timestamp,
      ...result,
    },
  ];
}

/**
 * Pure fold step. Returns a new array; never mutates `parts` or its elements.
 *
 * Ordering guarantee: a delta extends the last part only when the last part has
 * the same kind, so reasoning -> tool -> reasoning -> text yields four parts in order.
 */
export function reduceTurnParts(
  parts: readonly TranscriptPart[],
  event: TurnEvent,
): TranscriptPart[] {
  switch (event.type) {
    case 'reasoning':
      return appendReasoning(parts, event);
    case 'reasoning_usage':
      return recordReasoningUsage(parts, event);
    case 'reasoning_stop': {
      if (!parts.some(isOpenReasoning) && event.durationMs !== undefined) {
        return [
          ...parts,
          {
            kind: 'reasoning',
            text: '',
            startedAt: event.timestamp,
            endedAt: event.timestamp,
            durationMs: event.durationMs,
          },
        ];
      }
      return closeOpenReasoning(
        parts,
        event.timestamp,
        event.timeUnknown === true,
        event.stepMs,
        true,
        event.durationMs,
      );
    }
    case 'text':
      return appendText(parts, event);
    case 'tool_call':
      return applyToolCall(parts, event);
    case 'tool_result':
      return applyToolResult(parts, event);
    case 'clear_text': {
      if (event.scope === 'final') {
        const lastText = parts.findLastIndex((part) => part.kind === 'text');
        let boundary = -1;
        parts.forEach((part, index) => {
          // A reasoning receipt can arrive after the answer. Keep that
          // evidence without treating it as an action after the answer.
          if (part.kind !== 'text' && (part.kind !== 'reasoning' || index < lastText)) {
            boundary = index;
          }
        });
        return parts.filter((part, index) => index <= boundary || part.kind !== 'text');
      }
      if (event.scope === 'attempt') {
        let lastBoundary = -1;
        parts.forEach((part, index) => {
          if (part.kind !== 'text' && part.kind !== 'reasoning') lastBoundary = index;
        });
        return lastBoundary + 1 >= parts.length ? parts.slice() : parts.slice(0, lastBoundary + 1);
      }
      return parts.filter((part) => part.kind !== 'text');
    }
    case 'complete':
      return closeOpenReasoning(parts, event.timestamp);
    case 'notice': {
      const closed = closeOpenReasoning(parts, event.timestamp);
      const part: Extract<TranscriptPart, { kind: 'notice' }> = {
        kind: 'notice',
        tone: event.tone,
        text: event.text,
        startedAt: event.timestamp,
      };
      if (event.commandId) part.commandId = event.commandId;
      if (event.fallback) part.fallback = { ...event.fallback };
      return [...closed, part];
    }
    default:
      return parts.slice();
  }
}

/** Fold a complete event sequence from an empty transcript. */
export function reduceTurnEvents(events: readonly TurnEvent[]): TranscriptPart[] {
  return events.reduce<TranscriptPart[]>(reduceTurnParts, []);
}

/**
 * Render a legacy row (no persisted `parts`) as parts:
 * [reasoning(reasoningContent)?, text(content)?].
 */
export function legacyTurnParts(
  content: string,
  reasoningContent: string | undefined,
  createdAt: number,
): TranscriptPart[] {
  const parts: TranscriptPart[] = [];
  if (typeof reasoningContent === 'string' && reasoningContent.length > 0) {
    parts.push({
      kind: 'reasoning',
      text: reasoningContent,
      startedAt: createdAt,
      endedAt: createdAt,
      // A legacy row stored the text but never how long the model thought.
      timeUnknown: true,
    });
  }
  if (typeof content === 'string' && content.length > 0) {
    parts.push({ kind: 'text', text: content, startedAt: createdAt });
  }
  return parts;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Map a realtime WebSocket message to a turn event. Returns null for unrelated
 * types and for malformed payloads.
 */
export function turnEventFromWSMessage(msg: {
  type: string;
  payload: unknown;
  timestamp: number;
}): TurnEvent | null {
  const timestamp = finiteNumber(msg?.timestamp);
  if (timestamp === undefined || !isRecord(msg.payload)) return null;
  const payload = msg.payload;

  switch (msg.type) {
    case 'stream.thinking': {
      if (typeof payload.thinking !== 'string') return null;
      const thinkingTokens = finiteNumber(payload.thinkingTokens);
      const observedAt = finiteNumber(payload.observedAt);
      const event: TurnEvent = {
        type: 'reasoning',
        text: payload.thinking,
        timestamp: observedAt !== undefined && observedAt >= 0 ? observedAt : timestamp,
      };
      if (thinkingTokens !== undefined && thinkingTokens > 0) event.thinkingTokens = thinkingTokens;
      if (payload.reasoningKind === 'summary' || payload.reasoningKind === 'trace') {
        event.reasoningKind = payload.reasoningKind;
      }
      if (payload.timeUnknown === true) event.timeUnknown = true;
      if (payload.started === true) event.started = true;
      if (payload.active === true) event.active = true;
      return event;
    }
    case 'stream.thinking_stop': {
      const stepMs = finiteNumber(payload.stepMs);
      const durationMs = finiteNumber(payload.durationMs);
      const observedAt = finiteNumber(payload.observedAt);
      return {
        type: 'reasoning_stop',
        timestamp: observedAt !== undefined && observedAt >= 0 ? observedAt : timestamp,
        ...(payload.timeUnknown === true ? { timeUnknown: true as const } : {}),
        ...(stepMs !== undefined && stepMs > 0 ? { stepMs } : {}),
        ...(durationMs !== undefined && durationMs > 0 ? { durationMs } : {}),
      };
    }
    case 'stream.thinking_usage': {
      const thinkingTokens = finiteNumber(payload.thinkingTokens);
      return thinkingTokens !== undefined && thinkingTokens > 0
        ? {
            type: 'reasoning_usage',
            timestamp,
            thinkingTokens,
            ...(payload.standalone === true ? { standalone: true as const } : {}),
          }
        : null;
    }
    case 'stream.delta': {
      if (typeof payload.content !== 'string') return null;
      return { type: 'text', text: payload.content, timestamp };
    }
    case 'stream.tool_call': {
      const call = payload.toolCall;
      if (!isRecord(call)) return null;
      if (typeof call.id !== 'string' || call.id.length === 0) return null;
      if (typeof call.name !== 'string') return null;
      const input = call.input === undefined ? {} : call.input;
      if (!isRecord(input)) return null;
      return { type: 'tool_call', callId: call.id, name: call.name, input, timestamp };
    }
    case 'stream.tool_result': {
      const result = payload.toolResult;
      if (!isRecord(result)) return null;
      if (typeof result.callId !== 'string' || result.callId.length === 0) return null;
      if (typeof result.name !== 'string') return null;
      if (typeof result.output !== 'string') return null;
      return {
        type: 'tool_result',
        callId: result.callId,
        name: result.name,
        output: result.output,
        isError: result.isError === true,
        durationMs: finiteNumber(result.durationMs) ?? 0,
        ...(typeof result.archiveId === 'string' && result.archiveId.length > 0
          ? { archiveId: result.archiveId }
          : {}),
        timestamp,
      };
    }
    case 'stream.steering':
      if (typeof payload.commandId !== 'string' || typeof payload.content !== 'string') return null;
      return {
        type: 'notice',
        tone: 'info',
        commandId: payload.commandId,
        text: `You steered: ${payload.content}`,
        timestamp,
      };
    case 'stream.clear_content': {
      const scope =
        payload.scope === 'final' || payload.scope === 'attempt' ? payload.scope : undefined;
      return { type: 'clear_text', timestamp, ...(scope ? { scope } : {}) };
    }
    case 'stream.complete':
      return { type: 'complete', timestamp };
    case 'session.fallback.hop': {
      const fallback = readFallbackNotice(payload);
      if (!fallback) return null;
      return {
        type: 'notice',
        tone: 'info',
        text: fallbackHopNoticeText(fallback),
        timestamp,
        fallback,
      };
    }
    default:
      return null;
  }
}

const FALLBACK_REASON_LABELS: Record<FallbackHopReason, string> = {
  usage_limit: 'Usage limit reached',
  rate_limit: 'Rate limit reached',
  provider_error: 'Provider error',
  timeout: 'Request timed out',
};

/** Project exactly the same public route data for a live worker, a manager and a saved row. */
export function readFallbackNotice(value: unknown): FallbackNoticeDetail | null {
  if (!isRecord(value)) return null;
  const { fromModel, toModel, fromProvider, toProvider, reason, stepIndex } = value;
  if (typeof fromModel !== 'string' || typeof toModel !== 'string') return null;
  if (typeof reason !== 'string' || !Object.hasOwn(FALLBACK_REASON_LABELS, reason)) return null;
  return {
    fromModel,
    toModel,
    ...(typeof fromProvider === 'string' && fromProvider ? { fromProvider } : {}),
    ...(typeof toProvider === 'string' && toProvider ? { toProvider } : {}),
    reason: reason as FallbackHopReason,
    stepIndex:
      typeof stepIndex === 'number' && Number.isSafeInteger(stepIndex) && stepIndex >= 0
        ? stepIndex
        : 0,
  };
}

export function fallbackNoticeRoutes(detail: FallbackNoticeDetail) {
  return {
    from: fallbackStepKey({ provider: detail.fromProvider ?? '', model: detail.fromModel }),
    to: fallbackStepKey({ provider: detail.toProvider ?? '', model: detail.toModel }),
  };
}

/** Human text for a fallback-hop notice. Shared so live and persisted rows read the same. */
export function fallbackHopNoticeText(detail: FallbackNoticeDetail): string {
  const { from, to } = fallbackNoticeRoutes(detail);
  return `${FALLBACK_REASON_LABELS[detail.reason]} on ${from}. Continuing with ${to} (fallback ${detail.stepIndex + 1}).`;
}
