import type { FeedEntryLocal } from '$lib/types';
import { agentStore } from '$lib/stores/agents.svelte';
import { runStateStore } from '$lib/stores/run-state.svelte';

/** Per-call live evidence, never a row's historical type alone. A missing
 * owner/run/call/replay marker fails closed; a group is live only when one
 * of its own children is live. The tool wire payload has no origin runId: the
 * association is a display-only observation against the current authoritative
 * projection, not a durable proof of execution provenance. */
export function isFeedToolInvocationLive(entry: FeedEntryLocal): boolean {
  if (entry.metadata?.replayed === true || entry.metadata?.turnCompleted === true) return false;
  if (entry.type === 'tool_group') return (entry.entries ?? []).some(isFeedToolInvocationLive);
  if (entry.type !== 'tool_call') return false;
  const sessionId = entry.metadata?.sessionId;
  const callId = (entry.metadata?.toolCall as { id?: unknown } | undefined)?.id;
  if (typeof sessionId !== 'string' || typeof callId !== 'string' ||
      !runStateStore.isRunning(sessionId) || runStateStore.isStoppedByUser(sessionId) ||
      !runStateStore.isAuthoritativeActiveAgent(sessionId, entry.agentId)) return false;
  const runId = runStateStore.getRunId(sessionId);
  return agentStore.isAgentToolInvocationLive(sessionId, entry.agentId, callId, runId, entry.timestamp);
}
