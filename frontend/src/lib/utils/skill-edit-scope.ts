import { authStore } from '$lib/stores/auth.svelte';
import { projectStore } from '$lib/stores/project.svelte';
import { sessionStore } from '$lib/stores/sessions.svelte';
import { deviceRouting, isDeviceSessionKey } from '$lib/stores/device-routing.svelte';

export interface SkillEditScope {
  owner: string;
  project: string;
}
export const skillScopeKey = (scope: SkillEditScope | null) =>
  scope ? JSON.stringify([scope.owner, scope.project]) : '';
/** Match the existing local project resolution, but never synthesize a launch
 * root or dispatch an old editor's bytes to a linked machine. */
export function captureSkillEditScope(): SkillEditScope | null {
  const owner = authStore.user?.id;
  const sessionId = sessionStore.activeSessionId;
  if (!owner || deviceRouting.chat || isDeviceSessionKey(sessionId ?? '')) return null;
  const project =
    sessionStore.sessions.find((item) => item.id === sessionId)?.workingDirectory ||
    projectStore.requestPath;
  if (!project) return null;
  try {
    new Headers({ 'X-Koryphaios-Project': project });
  } catch {
    return null;
  }
  return { owner, project };
}
export const isCurrentSkillScope = (scope: SkillEditScope) =>
  skillScopeKey(scope) === skillScopeKey(captureSkillEditScope());
/** A blank pinned session intentionally prevents apiFetch from inheriting
 * another chat/device. The actual skill route resolves the explicit project. */
export const skillScopeHeaders = (scope: SkillEditScope) => ({
  'X-Koryphaios-Project': scope.project,
  'X-Koryphaios-Session': '',
  'Content-Type': 'application/json',
});
