/**
 * TurnTranscriptRecorder
 *
 * The single choke point where a manager turn gets its identity and its ordered
 * parts. See docs/architecture/transcript-integrity.md (Invariants 1 and 2).
 *
 * - beginTurn() allocates the turn's message id. Every manager `stream.*` event
 *   emitted while the turn is active is stamped with `payload.messageId`.
 * - Each stamped event is folded through the shared reducer, so the parts that
 *   are persisted are exactly the parts a live client would have built.
 * - Worker and critic events are neither stamped nor folded.
 */

import { reduceTurnParts, turnEventFromWSMessage, type TranscriptPart } from '@koryphaios/shared';

interface ActiveTurn {
  messageId: string;
  parts: TranscriptPart[];
}

export interface TranscriptObservation {
  sessionId: string;
  type: string;
  payload: unknown;
  timestamp: number;
  managerAgentId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface TurnTranscriptRecorderOptions {
  /** Called when a manager turn starts, before its first event is stamped. */
  onTurnBegin?: (sessionId: string) => void;
  /** Called when a session's transcript state is disposed. */
  onDispose?: (sessionId: string) => void;
}

export class TurnTranscriptRecorder {
  private readonly turns = new Map<string, ActiveTurn>();

  constructor(private readonly options: TurnTranscriptRecorderOptions = {}) {}

  beginTurn(sessionId: string, messageId: string): void {
    this.turns.set(sessionId, { messageId, parts: [] });
    this.options.onTurnBegin?.(sessionId);
  }

  currentMessageId(sessionId: string): string | undefined {
    return this.turns.get(sessionId)?.messageId;
  }

  /** Copy of the parts folded so far for the active turn; empty when none is active. */
  snapshotParts(sessionId: string): TranscriptPart[] {
    const turn = this.turns.get(sessionId);
    return turn ? turn.parts.slice() : [];
  }

  /** Close the turn identified by `messageId`. A newer turn that already began
   *  in the same session is left untouched, so a late `finally` from a superseded
   *  turn cannot stop the stamping of the current one. */
  endTurn(sessionId: string, messageId: string): void {
    if (this.turns.get(sessionId)?.messageId === messageId) this.turns.delete(sessionId);
  }

  dispose(sessionId: string): void {
    this.turns.delete(sessionId);
    this.options.onDispose?.(sessionId);
  }

  /**
   * Stamp and fold one outgoing event. Returns the payload to publish: the
   * caller's object unchanged, or a copy carrying `messageId`.
   */
  observe(input: TranscriptObservation): unknown {
    const turn = this.turns.get(input.sessionId);
    if (!turn) return input.payload;
    if (input.type === 'session.fallback.hop') {
      // A session-level notice. It is folded only into the turn it names, so a
      // hop published after that turn ended can never land in a later message.
      if (!isRecord(input.payload) || input.payload.messageId !== turn.messageId) {
        return input.payload;
      }
      const notice = turnEventFromWSMessage({
        type: input.type,
        payload: input.payload,
        timestamp: input.timestamp,
      });
      if (notice) turn.parts = reduceTurnParts(turn.parts, notice);
      return input.payload;
    }
    if (!input.type.startsWith('stream.')) return input.payload;
    if (!isRecord(input.payload) || input.payload.agentId !== input.managerAgentId) {
      return input.payload;
    }
    const stamped = { ...input.payload, messageId: turn.messageId };
    const event = turnEventFromWSMessage({
      type: input.type,
      payload: stamped,
      timestamp: input.timestamp,
    });
    if (event) turn.parts = reduceTurnParts(turn.parts, event);
    return stamped;
  }
}

function textOf(parts: readonly TranscriptPart[]): string {
  return parts.map((part) => (part.kind === 'text' ? part.text : '')).join('');
}

/**
 * Work out whether the live transcript's trailing answer must be rewritten so
 * the displayed text and the persisted content agree. The reducer chooses
 * the parts that survive an answer replacement, including late usage receipts.
 *
 * `toPersist` is the assistant message content. A multi-round API turn
 * persists only its final answer while the live parts still hold narration
 * before the last tool part. A CLI harness performs its whole turn in one
 * provider call, so `toPersist` already contains that narration too. Comparing
 * the tail alone against the whole content made every CLI turn look changed:
 * the final reconciliation cleared the answer and re-emitted the entire
 * response as one delta at the end, duplicating the narration the reader had
 * already seen.
 */
function reconcileFinalText(parts: readonly TranscriptPart[], toPersist: string) {
  const streamedText = textOf(parts);
  if (streamedText === toPersist) return undefined;
  const kept = reduceTurnParts(parts, { type: 'clear_text', scope: 'final', timestamp: 0 });
  const headText = textOf(kept);
  const tailText = streamedText.slice(headText.length);
  // When the persisted content repeats the streamed narration, only its tail
  // is the part that replaces (or extends) the trailing answer.
  const target = toPersist.startsWith(headText) ? toPersist.slice(headText.length) : toPersist;
  return target === tailText ? undefined : { kept, tailText, target };
}

export function finalTextStreamUpdate(parts: readonly TranscriptPart[], toPersist: string) {
  const update = reconcileFinalText(parts, toPersist);
  if (!update) return undefined;
  if (update.target.startsWith(update.tailText)) {
    return { replace: false, content: update.target.slice(update.tailText.length) };
  }
  return { replace: true, content: update.target };
}

/**
 * Reconcile the trailing answer with the saved content. Earlier narration,
 * tool activity and reasoning stay in the transcript when the answer changes.
 */
export function finalizeParts(
  parts: readonly TranscriptPart[],
  toPersist: string,
  createdAt: number,
): TranscriptPart[] {
  const closed = reduceTurnParts(parts, { type: 'complete', timestamp: createdAt });
  const update = reconcileFinalText(closed, toPersist);
  if (!update) return closed;
  if (!update.target) return update.kept;
  const keptParts = new Set(update.kept);
  const startedAt =
    closed.find((part) => part.kind === 'text' && !keptParts.has(part))?.startedAt ?? createdAt;
  return reduceTurnParts(update.kept, { type: 'text', text: update.target, timestamp: startedAt });
}
