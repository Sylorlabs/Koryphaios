import type { Session } from '@koryphaios/shared';
import { z } from 'zod/v4';
import { serverLog } from '../logger';
import { getInstalledContext } from '../runtime/context-access';

export const CHAT_PREFERENCES = { busySendAction: ['steer', 'queue', 'interrupt'] as const };
const patchSchema = z.strictObject({ busySendAction: z.enum(CHAT_PREFERENCES.busySendAction) });

/** Mirror the committed preference to other windows, including a composer mid-turn. */
export function publishChatPreference(session: Session) {
  try {
    getInstalledContext().wsManager.broadcastEphemeral({
      type: 'session.updated',
      sessionId: session.id,
      timestamp: Date.now(),
      payload: { session },
    });
  } catch {
    // The edit already committed. A dropped window must not cause an agent retry.
    serverLog.debug('The chat preference will apply on reload.');
  }
}

/** Only the verified tool context supplies the chat. No queue operation runs here. */
export async function chatPreferences(sessionId: string, patch?: unknown, signal?: AbortSignal) {
  const edit = patch === undefined ? undefined : patchSchema.parse(patch);
  const { sessions } = getInstalledContext();
  const current = await sessions.getActive(sessionId);
  if (!current) throw new Error('This chat is no longer active.');
  const busySendAction = current.busySendAction ?? 'steer';
  if (!edit || edit.busySendAction === busySendAction) return { busySendAction };
  signal?.throwIfAborted();
  const saved = await sessions.update(sessionId, edit, current.version);
  if (!saved)
    throw new Error(
      'This chat changed during the edit. Read its current settings before retrying.',
    );
  publishChatPreference(saved);
  return { busySendAction: saved.busySendAction ?? 'steer' };
}
