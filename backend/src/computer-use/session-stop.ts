import { stopSessionComputerUse } from './control';
import { computerLiveSnapshot, endComputerActivity } from './live';
import { getInstalledContext } from '../runtime/context-access';
import { stopChatRun } from '../services/chat-run-control';

export async function stopComputerSession(sessionId: string): Promise<void> {
  const reason = 'Computer use stopped by the user';
  const expectedRunId = computerLiveSnapshot(Date.now(), sessionId).runId;
  if (
    expectedRunId &&
    getInstalledContext().kory.activeAgentRun(sessionId, 'kory-manager') !== expectedRunId
  ) {
    endComputerActivity(sessionId);
    return;
  }
  stopSessionComputerUse(sessionId, reason);
  endComputerActivity(sessionId);
  await stopChatRun(sessionId, { expectedRunId, message: reason });
}
