import type { Goal } from '@koryphaios/shared';
import type { WSManager } from '../ws/ws-manager';

/** Authenticated per-chat lists are the ownership boundary for shared goals.
 * Do not serialize project/workspace goal content into global socket events. */
export function publishGoalUpdate(ws: WSManager, goal: Goal | undefined, deleted = false) {
  if (!goal) return undefined;
  const timestamp = Date.now();
  if (goal.scope === 'session' && goal.sessionId) {
    ws.broadcastToSession(goal.sessionId, {
      type: 'goals.updated',
      sessionId: goal.sessionId,
      timestamp,
      payload: deleted ? { deletedId: goal.id } : { goal },
    });
  } else {
    ws.broadcast({ type: 'goals.updated', timestamp, payload: { refresh: true } });
  }
  return goal;
}
