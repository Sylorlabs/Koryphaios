import { apiFetch } from '$lib/api.svelte';
import { apiUrl } from '$lib/utils/api-url';
import { toastStore, UNDO_LABEL } from './toast.svelte';

const labels = {
  general: 'Manager notes · General',
  ui: 'Manager notes · UI and frontend',
  backend: 'Manager notes · Backend',
  review: 'Manager notes · Review',
  test: 'Manager notes · Testing',
  critic: 'Manager notes · Critic',
  fact: 'Universal memory',
  preference: 'Universal preferences',
  rule: 'Universal rules',
  projectPreference: 'Project preferences',
  projectFact: 'Project memory',
  projectRule: 'Project rules',
  session: 'Session memory',
};

async function respond(
  sessionId: string,
  id: string,
  action: 'undo' | 'save' | 'replace',
  restoring = false,
) {
  try {
    const response = await apiFetch(apiUrl('/api/memory/notice'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Koryphaios-Session': sessionId },
      body: JSON.stringify({ id, action }),
    });
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error();
    if (action === 'undo')
      toastStore.info(restoring ? 'Previous preference restored.' : 'Memory removed.');
    else if (!result.data?.length) toastStore.info('Already in memory.');
    else showMemoryNotices(sessionId, result.data);
  } catch {
    if (action === 'replace') {
      toastStore.error('Could not replace this preference. Review it in Memory.');
      return;
    }
    toastStore.error(
      action === 'undo'
        ? 'Could not undo this save. Review the entry in Memory.'
        : 'Could not save this entry. Check your Memory settings.',
    );
  }
}

// Native confirmation and a retried HTTP receipt can describe the same save.
const shownNotices = new Set<string>();

/** A dismissed or expired suggestion never writes. Only a validated receipt
 * can issue an action and it stays attached to the originating chat. */
export function showMemoryNotices(sessionId: string, notices: unknown) {
  if (!Array.isArray(notices)) return;
  for (const notice of notices) {
    if (
      !notice ||
      typeof notice.id !== 'string' ||
      typeof notice.text !== 'string' ||
      !Object.hasOwn(labels, notice.kind)
    )
      continue;
    const { id, text, action, previous } = notice;
    if (action !== 'undo' && action !== 'save' && action !== 'replace') continue;
    if (
      action === 'replace' &&
      (notice.kind !== 'preference' || typeof previous !== 'string' || !previous.trim())
    )
      continue;
    const key = JSON.stringify([sessionId, id, action]);
    if (shownNotices.has(key)) continue;
    if (shownNotices.size >= 512) shownNotices.delete(shownNotices.values().next().value!);
    shownNotices.add(key);
    const label = labels[notice.kind as keyof typeof labels];
    if (action === 'replace') {
      toastStore.warning(`${label} · Replace “${previous}” with “${text}”?`, {
        duration: 30_000,
        action: { label: 'Replace', run: () => void respond(sessionId, id, action) },
      });
    } else if (action === 'save') {
      toastStore.warning(`Save “${text}” to ${label}?`, {
        duration: 30_000,
        action: { label: 'Save', run: () => void respond(sessionId, id, action) },
      });
    } else if (action === 'undo') {
      const replaced = notice.kind === 'preference' && typeof previous === 'string';
      toastStore.success(`${replaced ? 'Updated' : 'Saved to'} ${label} · ${text}`, {
        duration: 15_000,
        action: { label: UNDO_LABEL, run: () => void respond(sessionId, id, action, replaced) },
      });
    }
  }
}
