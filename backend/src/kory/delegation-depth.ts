import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Delegation depth bounds how far a worker may fan out. The manager is depth 0;
 * a worker it starts runs at depth 1 and may delegate once more; that
 * sub-worker runs at depth 2 and cannot delegate further. Depth travels with
 * the async context rather than through every pipeline signature, so the
 * worker's ToolContext can read it where it is built.
 *
 * The same frame carries agent lineage: `agentId` is the agent whose code is
 * running (set by `runAsAgent` where a worker builds its delegate hook), and
 * `parentAgentId` is the agent that delegated the work the frame runs.
 */
export const MAX_DELEGATION_DEPTH = 2;

type DelegationFrame = {
  depth: number;
  agentId?: string;
  parentAgentId?: string;
};

const frameStorage = new AsyncLocalStorage<DelegationFrame>();

/** Depth of the agent whose code is currently running (0 outside any worker). */
export function currentDelegationDepth(): number {
  return frameStorage.getStore()?.depth ?? 0;
}

/** Run `fn` as an agent at `depth`. Work it schedules inherits that depth, so
 *  detached callbacks must re-enter at depth 0 when they start a manager turn.
 *  `parentAgentId` names the agent that delegated this work; it is read by the
 *  spawned agent's `agent.spawned` event and by nothing else. */
export function runAtDelegationDepth<T>(
  depth: number,
  fn: () => T,
  options?: { parentAgentId?: string },
): T {
  return frameStorage.run(
    {
      depth: Math.max(0, Math.floor(depth)),
      ...(options?.parentAgentId ? { parentAgentId: options.parentAgentId } : {}),
    },
    fn,
  );
}

/** Run `fn` with `agentId` as the agent whose code is executing, keeping the
 *  current depth. A worker wraps its delegate hook in this so a sub-worker it
 *  starts reads the worker, not the manager, as its parent. */
export function runAsAgent<T>(agentId: string, fn: () => T): T {
  return frameStorage.run({ depth: currentDelegationDepth(), agentId }, fn);
}

/** The agent whose code is running in this async context, when one has set it. */
export function currentAgentId(): string | undefined {
  return frameStorage.getStore()?.agentId;
}

/** The agent that delegated the work this async context is running, if any. */
export function currentDelegatingAgentId(): string | undefined {
  return frameStorage.getStore()?.parentAgentId;
}

/** Whether an agent at `depth` may start a sub-agent. */
export function canDelegateAtDepth(depth: number): boolean {
  return depth < MAX_DELEGATION_DEPTH;
}
