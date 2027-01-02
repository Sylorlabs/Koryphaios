// Stop semantics shared by the user's Stop button and the agent interrupt_chat
// tool. Both must cancel the same things, in the same order, or an agent-driven
// stop could leave work running that the user's Stop would have ended.

import { getInstalledContext } from '../runtime/context-access';
import { ConflictError } from '../errors/types';
import { laneRun } from '../runtime/lanes';

export interface StopChatRunOptions {
  /** Never stop a successor after a slow transport round trip. */
  expectedRunId?: string;
  /** A steer is a cancel-and-continue handoff: no visible "cancelled" banner. */
  steering?: boolean;
  /** Banner text for the transcript when not steering. */
  message?: string;
}

/** Cancel the chat's active run, its workers and pending goal drive, then
 *  tell the chat's clients. The stop response never waits on the follow-up
 *  goal cleanup. */
export async function stopChatRun(
  sessionId: string,
  options: StopChatRunOptions = {},
): Promise<void> {
  const { kory, goalDriver, wsManager } = getInstalledContext();
  if (
    options.expectedRunId &&
    kory.activeAgentRun(sessionId, 'kory-manager') !== options.expectedRunId
  )
    throw new ConflictError('The chat has moved to a different turn. Refresh before stopping it.');
  // Fence Goal Mode before releasing the run. Its delayed persistence must
  // never issue another session cancellation against a later owner.
  laneRun('chat-stop.pause-goal', () => goalDriver.pauseForSession(sessionId));
  await kory.cancelSessionWorkers(sessionId);
  if (options.steering) return;
  wsManager.broadcastToSession(sessionId, {
    type: 'system.info',
    payload: { message: options.message ?? 'Session cancelled' },
    timestamp: Date.now(),
    sessionId,
  });
}
