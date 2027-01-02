import type { Checklist } from '@koryphaios/shared';
import { getContext } from '../context';

/** Session-private updates travel only to subscribers of that chat. Shared
 * scope updates send a content-free invalidation: each client's pinned GET
 * rechecks workspace/project ownership before returning any data or IDs. */
export function publishChecklistUpdate(checklist: Checklist | undefined, deleted = false) {
  if (!checklist) return undefined;
  const { wsManager } = getContext();
  const timestamp = Date.now();
  if (checklist.scope === 'session' && checklist.sessionId) {
    wsManager.broadcastToSession(checklist.sessionId, {
      type: 'checklists.updated',
      sessionId: checklist.sessionId,
      timestamp,
      payload: deleted ? { deletedId: checklist.id } : { checklist },
    });
  } else {
    wsManager.broadcast({ type: 'checklists.updated', timestamp, payload: { refresh: true } });
  }
  return checklist;
}
