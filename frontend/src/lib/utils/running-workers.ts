import type { AgentStatus } from '@koryphaios/shared';
import { TERMINAL_AGENT_STATUSES } from '$lib/stores/run-state-core';

/**
 * The workers the title bar counts as running. A worker that failed or was
 * stopped is finished, so filtering on `done` alone left a green "1 agent" badge
 * up after everything had stopped.
 */
export function runningWorkers<
  T extends { status: AgentStatus; identity: { id: string; role?: string } },
>(agents: readonly T[]): T[] {
  return agents.filter(
    (agent) =>
      agent.identity.id !== 'kory-manager' &&
      agent.identity.role !== 'manager' &&
      agent.status !== 'idle' &&
      !TERMINAL_AGENT_STATUSES.has(agent.status),
  );
}
