import type { SessionComposerControls, Session } from '@koryphaios/shared';
import { ConflictError, NotFoundError, ValidationError } from '../errors/types';
import type { ISessionStore } from '../stores/session-store';
import { sanitizeComposerControls } from '../stores/session-composer-control-shape';

export type ComposerControlSelection = Omit<SessionComposerControls, 'revision'>;

/** Full selection replacement, not a generic Session patch. The independent
 * revision guards user intent; the session row CAS protects concurrent metadata. */
export async function updateSessionComposerControls(
  store: ISessionStore,
  sessionId: string,
  expectedRevision: number,
  selection: ComposerControlSelection,
): Promise<Session> {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)
    throw new ValidationError('Invalid composer revision');
  if (!selection || typeof selection !== 'object' || 'revision' in selection)
    throw new ValidationError('Unknown composer selection field');
  const controls = sanitizeComposerControls({ ...selection, revision: expectedRevision + 1 });
  if (!controls) throw new ValidationError('Unknown or invalid composer selection field');
  for (let attempt = 0; attempt < 4; attempt++) {
    const current = await store.get(sessionId);
    if (!current) throw new NotFoundError('Session', sessionId);
    if (current.archivedAt !== undefined)
      throw new ConflictError('Recover chat before changing controls');
    if ((current.composerControls?.revision ?? 0) !== expectedRevision)
      throw new ConflictError('Composer controls changed; reload before retrying');
    const updated = await store.update(sessionId, { composerControls: controls }, current.version);
    if (updated) return updated;
  }
  throw new ConflictError('Composer controls changed concurrently; reload before retrying');
}
