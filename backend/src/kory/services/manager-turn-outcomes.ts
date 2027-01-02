// Pure manager-turn outcome helpers, extracted from ManagerTurnService.
//
// These decide how a finished LLM turn is classified (no output at all,
// safe to hop models, pinned skills) and carry the turn's result/continuation
// constants. No host, store or provider access, so they are trivially testable
// and shared by the manager without dragging in the whole turn service.

import type { ContextBreakdown } from '@koryphaios/shared';
import { isPersonalSkillPinnable } from '../skills';
import { RESPONSE_STYLE_SKILL_NAME } from '../response-style-skill';
import type { CompletedToolCall } from './TurnRuntime.types';

/** A provider that explicitly cannot discard its native transcript must never
 *  answer a regeneration from the old branch. The caller turns this into the
 *  normal websocket notification path instead of silently returning stale
 *  context. */
export class UnsupportedFreshRegenerationError extends Error {
  constructor(readonly providerName: string) {
    super(`${providerName} cannot start a fresh conversation for regeneration.`);
    this.name = 'UnsupportedFreshRegenerationError';
  }
}

export interface LLMTurnResult {
  /** A configured hop before first output owns all subsequent tool turns. */
  fallbackRoute?: {
    model: string;
    provider: import('../../providers/types').Provider;
    reasoningLevel?: string;
  };
  success: boolean;
  failure?: Error;
  content?: string;
  usage?: {
    tokensIn: number;
    tokensOut: number;
    usageKnown: boolean;
    /** True when tokensIn is approximate (cumulative agentic-harness total
     *  or clamped to the trusted window). Withheld from auto-compact. */
    estimated?: boolean;
    cachedInputTokens?: number;
    cacheWriteInputTokens?: number;
    breakdown?: ContextBreakdown;
    /**
     * Injected skill prompt chars for the turn (manifest `skillContextCost`,
     * including manifest overhead). Provider-reported `tokensIn` already
     * includes these chars, so the auto-compact trigger subtracts them via
     * nonSkillTokensForCompaction — otherwise skill-heavy turns self-trigger
     * compaction that pruning cannot relieve.
     */
    skillContextCostChars?: number;
    /** Re-injected prompt prefix; never includes conversation/tool results. */
    standingContextTokens?: number;
    reservedOutputTokens?: number;
  };
  completedToolCalls?: CompletedToolCall[];
  needsToolRepair?: boolean;
  /** A native CLI harness performed work, even though it did not request a Kory tool call. */
  observedNativeTool?: boolean;
  /** The stream was cancelled because its output repeated exactly. */
  loopDetected?: boolean;
  /** Provider terminal reason, used to distinguish output exhaustion from errors. */
  finishReason?: import('../../providers/types').ProviderEvent['finishReason'];
}

/** Encourages every manager to close a turn with buttons when a decision waits. */
export const NEXT_STEP_GUIDANCE =
  '\n\n• NEXT-STEP BUTTONS: When your final answer leaves the user a decision (apply the fix you diagnosed, choose between approaches, continue with a follow-up, commit), call suggest_next_step just before that answer with one short question and 1-3 button labels, your recommendation first. The user can then answer with one click. Prefer this to ending your answer with "Want me to…?". Skip it when nothing is pending, never invent a decision to fill it, and use ask_user only when you cannot continue the turn without the answer.';

// A run that used tools and then ended without a user-facing answer is
// unfinished, not complete. Kory hands the turn back to the model this many
// times so the model finishes the work itself; past this the run is reported
// as unfinished rather than being marked done on the model's behalf.
export const MAX_FINAL_ANSWER_CONTINUATIONS = 2;
// Output-limit stops are resumable. Keep this bounded so a provider that
// repeatedly exhausts its limit cannot create an unattended billing loop.
export const MAX_OUTPUT_LIMIT_CONTINUATIONS = 3;

/** No text, reasoning or tool work reached the user: the same turn can be retried whole. */
export function turnProducedNoOutput(result: {
  content?: string;
  reasoningContent?: string;
  completedToolCalls?: unknown[];
  observedNativeTool?: boolean;
}): boolean {
  return (
    !result.content &&
    !result.reasoningContent &&
    (result.completedToolCalls?.length ?? 0) === 0 &&
    !result.observedNativeTool
  );
}

/** No tool call is pending and no native CLI tool ran, so continuing on another model
 *  cannot duplicate a side effect or leave a tool call without its result. */
export function atSafeHopBoundary(result: {
  completedToolCalls?: unknown[];
  observedNativeTool?: boolean;
}): boolean {
  return (result.completedToolCalls?.length ?? 0) === 0 && !result.observedNativeTool;
}

/**
 * Skills pinned on every manager turn regardless of prompt routing. The
 * user's response style is a voice contract, not a task heuristic, so it is
 * always in the bundle when the personal copy is readable. Plan mode adds its
 * operating contract on top.
 */
export function alwaysPinnedSkills(interactionMode: string | undefined): string[] {
  const pins: string[] = [];
  if (isPersonalSkillPinnable(RESPONSE_STYLE_SKILL_NAME)) pins.push(RESPONSE_STYLE_SKILL_NAME);
  if (interactionMode === 'plan') pins.push('plan-mode');
  return pins;
}
