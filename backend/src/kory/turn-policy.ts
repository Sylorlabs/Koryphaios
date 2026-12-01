// Turn policy — pure continuation/usage predicates shared by the manager turn
// loop and its tests, extracted from manager.ts.
//
// Every function here is a pure decision over its arguments: no session state,
// no stores, no emission. Keeping the policies together (and out of the god
// file) is what lets the turn loop read as orchestration while the guard
// semantics stay unit-testable in isolation.

import type { ContextBreakdown } from '@koryphaios/shared';
import type { ProviderEvent, ProviderMessage } from '../providers/types';
import type { TaskContract } from './prompts';

/** Character weight of a provider message list — feeds the context bar's
 *  "chat" segment estimate (images weighted as ~1k tokens' worth of chars). */
/** Split conversation size into CHAT (what the user typed + what the agent
 *  typed back) vs TOOL traffic (tool calls + tool results). The context bar
 *  shows these separately — "chat" should be only the conversation, never the
 *  tool plumbing. */
/** Guard: hand the turn back to the model when a run used tools but produced no
 *  user-facing answer, instead of declaring the task complete for it. Bounded by
 *  `attempts`/`maxAttempts` so a persistently-silent provider cannot loop. */
export function shouldRequestFinalAnswer(args: {
  noFinalContent: boolean;
  toolActivity: boolean;
  attempts: number;
  maxAttempts: number;
  stoppedByUser: boolean;
  turnFailure: boolean;
}): boolean {
  if (args.stoppedByUser || args.turnFailure) return false;
  if (!args.noFinalContent || !args.toolActivity) return false;
  return args.attempts < args.maxAttempts;
}

/** Only a provider-reported output exhaustion is resumable. Stream errors,
 * user cancellation, and ordinary stop reasons must remain terminal. */
/** The workspace pin a worker's ToolContext carries. A durable YOLO preset
 *  is the chat's explicit unconstrained choice, so its workers get no
 *  mandatory boundary and run like the manager's tools; every other preset
 *  pins the worker to its own directory (its worktree when isolated). */
export function subAgentRequiredWorkspaceRoot(
  permissionMode: string | undefined,
  workerWorkingDirectory: string,
): string | undefined {
  return permissionMode === 'yolo' ? undefined : workerWorkingDirectory;
}

export function shouldContinueAfterOutputLimit(args: {
  finishReason: ProviderEvent['finishReason'];
  attempts: number;
  maxAttempts: number;
  stoppedByUser: boolean;
  turnFailure: boolean;
}): boolean {
  if (args.stoppedByUser || args.turnFailure) return false;
  if (args.finishReason !== 'max_tokens') return false;
  return args.attempts < args.maxAttempts;
}

/**
 * The provider receives the machine-readable task contract; the visible agent
 * thread must not read as raw JSON. Render the same contract as prose for the
 * manager's instruction to the sub-agent.
 */
export function formatWorkerInstruction(
  message: string,
  contract?: TaskContract,
): string {
  if (!contract || !message.startsWith('IMMUTABLE TASK CONTRACT:')) return message;
  // A retry appends its review findings after the contract. They are already
  // prose and are the actionable part, so keep whatever follows the JSON.
  const contractJson = `IMMUTABLE TASK CONTRACT:\n${JSON.stringify(contract, null, 2)}`;
  const remainder = message.startsWith(contractJson)
    ? message.slice(contractJson.length).trim()
    : '';
  const lines = [`Goal: ${contract.goal}`];
  if (contract.scope.length) lines.push(`Scope: ${contract.scope.join(', ')}`);
  if (contract.constraints.length) lines.push(`Constraints: ${contract.constraints.join('; ')}`);
  if (contract.acceptanceCriteria.length) {
    lines.push('Acceptance criteria:', ...contract.acceptanceCriteria.map((item) => `- ${item}`));
  }
  if (contract.requiredEvidence.length) {
    lines.push('Required evidence:', ...contract.requiredEvidence.map((item) => `- ${item}`));
  }
  if (remainder) lines.push('', remainder);
  return lines.join('\n');
}

/** Guard: after a 25-turn cap, request one automatic continuation only when
 *  work remains and no followup was already issued for this chain. */
export function shouldAutoContinueAfterCap(args: {
  turnCount: number;
  stoppedByUser: boolean;
  hasOpenTasks: boolean;
  lastToolCallCount: number;
  alreadyIssued: boolean;
}): boolean {
  if (args.stoppedByUser || args.alreadyIssued) return false;
  if (args.turnCount < 25) return false;
  return args.hasOpenTasks || args.lastToolCallCount > 0;
}
/** Patch provider-reported output tokens onto a dispatch-time breakdown.
 *  Input buckets stay as the dispatch chars/4 estimate; Output is exact
 *  provider data (post-clamp occupancy), set only when usageKnown. Returns
 *  the breakdown untouched at dispatch (output 0) and passes undefined
 *  through so callers keep their existing spread guards. */
export function applyUsageOutput(
  breakdown: ContextBreakdown | undefined,
  tokensOut: number | undefined,
  usageKnown: boolean,
): ContextBreakdown | undefined {
  if (!breakdown) return undefined;
  if (!usageKnown || typeof tokensOut !== 'number') return breakdown;
  return { ...breakdown, output: Math.max(0, Math.floor(tokensOut)) };
}

export function estimateProviderMessagesChars(messages: ProviderMessage[]): {
  chat: number;
  tools: number;
} {
  let chat = 0;
  let tools = 0;
  for (const m of messages) {
    // role:'tool' messages are tool results even when content is a plain string.
    if (typeof m.content === 'string') {
      if (m.role === 'tool') tools += m.content.length;
      else chat += m.content.length;
      continue;
    }
    for (const b of m.content) {
      if (b.type === 'text') chat += b.text?.length ?? 0;
      else if (b.type === 'image' || b.type === 'audio' || b.type === 'video') {
        // Base64 decodes to ~0.75 byte/char; the caller converts chars to
        // tokens via chars/4, so tokens ≈ base64Len*0.75/4. No payload (e.g. a
        // CLI-harness transcript reference) falls back to ~1k tokens of chars.
        const base64Len = (b.type === 'image' ? b.imageData : b.mediaData)?.length ?? 0;
        chat += base64Len > 0 ? Math.ceil(base64Len * 0.75) : 4000;
      } else if (b.type === 'tool_use')
        tools += (b.toolName?.length ?? 0) + JSON.stringify(b.toolInput ?? {}).length;
      else if (b.type === 'tool_result') tools += b.toolOutput?.length ?? 0;
    }
  }
  return { chat, tools };
}
