import { nextStepFromToolCall, type NextStep } from '@koryphaios/shared';
import type { FeedEntryLocal } from '$lib/types';

export interface PendingNextStep {
  /** The tool call's id: stable across the live row and the reloaded one. */
  key: string;
  step: NextStep;
}

/**
 * The decision still waiting on the user in one chat: the newest successful
 * `suggest_next_step` call that no user message has followed. Derived from the
 * transcript alone, so it is the same live and after a reload.
 */
export function pendingNextStep(feed: readonly FeedEntryLocal[]): PendingNextStep | null {
  const failed = new Set<string>();
  let newestTurn: string | undefined;
  for (let index = feed.length - 1; index >= 0; index--) {
    const entry = feed[index]!;
    if (entry.type === 'user_message') return null;
    if (entry.metadata?.isSubAgent) continue;
    // Only the newest turn's decision is pending: a restart or usage-limit
    // continuation starts a new turn without a user message in between.
    const turn = entry.metadata?.turnMessageId;
    if (typeof turn === 'string') {
      newestTurn ??= turn;
      if (turn !== newestTurn) return null;
    }
    const result = entry.metadata?.toolResult as { callId?: string; isError?: boolean } | undefined;
    if (result?.isError) {
      if (result.callId) failed.add(result.callId);
      continue;
    }
    const call = entry.metadata?.toolCall as
      { id?: string; name?: string; input?: unknown } | undefined;
    if (!call?.name || (call.id && failed.has(call.id))) continue;
    const step = nextStepFromToolCall(call.name, call.input);
    if (step) return { key: call.id || entry.id, step };
  }
  return null;
}
