import { apiFetch } from '$lib/api.svelte';
import { apiUrl } from '$lib/utils/api-url';
import { sessionStore } from '$lib/stores/sessions.svelte';
import { onSessionRemoved } from '$lib/stores/session-removal';
import type { SessionComposerControls, Session } from '@koryphaios/shared';
import { createComposerControlSync, type ComposerControlSelection } from './composer-control-sync';

/** All writes/reloads carry the captured recipient ID in URL and transport
 * header. No provider-wide activation or permission mutation is possible here. */
async function requestSession(id: string, init?: RequestInit): Promise<Session> {
  const response = await apiFetch(
    apiUrl(`/api/sessions/${encodeURIComponent(id)}${init ? '/composer-controls' : ''}`),
    {
      ...init,
      headers: { 'Content-Type': 'application/json', 'X-Koryphaios-Session': id },
    },
  );
  const body = await response.json();
  if (!response.ok || !body?.ok || body?.data?.id !== id) {
    throw new Error(
      typeof body?.error === 'string' ? body.error : 'Could not save this chat’s controls.',
    );
  }
  const session = body.data as Session;
  sessionStore.handleSessionUpdate(session);
  return session;
}

export const composerControlSync = createComposerControlSync({
  async write(
    id,
    expectedRevision,
    selection: ComposerControlSelection,
  ): Promise<SessionComposerControls> {
    const session = await requestSession(id, {
      method: 'PATCH',
      body: JSON.stringify({ expectedRevision, selection }),
    });
    if (!session.composerControls) throw new Error('The chat returned no composer controls.');
    return session.composerControls;
  },
  async reload(id) {
    return (await requestSession(id)).composerControls;
  },
});

onSessionRemoved((id) => composerControlSync.forget(id));
