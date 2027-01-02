import { loadRoleGuidanceNotes } from '../agent-settings';
import { serverLog } from '../logger';
import { ROLE_GUIDANCE_LABELS, roleGuidanceText, type RoleGuidanceRole } from '@koryphaios/shared';

/** Standing guidance is scoped to the selected role; never concatenate notes
 * for unrelated roles. If a route learned a tiny context window, preserve a
 * bounded excerpt and make its truncation explicit. */
export function roleGuidancePrompt(
  notes: Record<string, string> | null | undefined,
  role: RoleGuidanceRole,
  maxChars = 20_000,
): string {
  const text = roleGuidanceText(notes, role).trim();
  if (!text) return '';
  const excerpt = text.slice(0, maxChars);
  return `\n\n## User standing guidance for ${ROLE_GUIDANCE_LABELS[role]}\n${excerpt}${excerpt.length < text.length ? '\n[Additional role guidance truncated for context budget.]' : ''}`;
}

/** Read the exact source project, not whichever chat or worker is selected.
 * Invalid/unavailable guidance is omitted rather than borrowed from a different project. */
export function projectRoleGuidancePrompt(
  projectRoot: string,
  role: RoleGuidanceRole,
  maxChars?: number,
): string {
  try {
    return roleGuidancePrompt(loadRoleGuidanceNotes(projectRoot), role, maxChars);
  } catch {
    serverLog.warn('Project role guidance unavailable; no unrelated guidance was loaded');
    return '';
  }
}
