import type { ProviderMessage } from '../../providers/types';
import {
  planContextWindowProjection,
  projectionMessagesTokenUpperBound,
  buildProjectionCheckpointMessage,
} from '../../cache/context-window-projection';
import { buildDeterministicProjectionSummary } from './context-projection-summary';

/** A worker's budget applies to its own history. It cannot compact its parent
 * or submit a hidden summarization request to a second account. */
export function projectWorkerContext(input: {
  sessionId: string;
  agentId: string;
  model: string;
  window: number | undefined;
  maxTokens: number;
  overheadTokens: number;
  messages: ProviderMessage[];
}) {
  const { window, messages, maxTokens } = input;
  if (!window || messages.length === 0) return { messages, maxTokens };
  const plan = planContextWindowProjection({
    sourceContextKey: JSON.stringify([input.sessionId, input.agentId]),
    targetModel: input.model,
    targetWindow: window,
    reservedOutputTokens: Math.min(maxTokens, Math.max(1, Math.floor(window * 0.2))),
    stableOverheadTokens: input.overheadTokens,
    messages,
  });
  const outputLimit = plan.reservedOutputTokens;
  if (!plan.required) return { messages, maxTokens: outputLimit };
  const tooLarge = () =>
    new Error(
      'The latest worker input exceeds the selected context budget. Increase the budget or shorten the request.',
    );
  // An assistant tool call and its results have to travel together.
  let from = plan.checkpointSource.length;
  while (from > 0 && messages[from]?.role === 'tool') --from;
  if (!from || messages[from]?.role === 'tool') throw tooLarge();
  const tail = messages.slice(from);
  const available = plan.targetInputBudget - projectionMessagesTokenUpperBound(tail);
  if (available < 400) throw tooLarge();
  const before = messages.slice(0, from);
  const summary = buildDeterministicProjectionSummary(
    before,
    '',
    Math.min(24000, (available - 120) * 4),
    'worker',
  );
  const checkpoint = buildProjectionCheckpointMessage(
    {
      ...plan,
      checkpointSourceMessageCount: from,
      checkpointSourceTokens: projectionMessagesTokenUpperBound(before),
    },
    summary,
  );
  // Use the same user-role history marker as projectMessagesForProvider. CLI
  // adapters replace system messages with their own developer instructions.
  const projected: ProviderMessage[] = [
    { role: 'user', content: String(checkpoint.content) },
    ...tail,
  ];
  if (projectionMessagesTokenUpperBound(projected) > plan.targetInputBudget) throw tooLarge();
  return { messages: projected, maxTokens: outputLimit };
}
