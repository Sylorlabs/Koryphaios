import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { db, sessions } from '../db';
import { eq } from 'drizzle-orm';
import { NotFoundError, ValidationError } from '../errors/types';
import { WORKSPACE_MARKER } from '../memory/unified-memory';
import type { Checklist, ChecklistScope } from '@koryphaios/shared';

const LOCAL_USER_ID = 'local-user';
export interface ChecklistContext {
  sessionId?: string;
  principalId?: string;
  archived?: boolean;
  projectPath?: string;
  workspacePath?: string;
}
function canonicalDirectory(path: string | undefined): string | undefined {
  if (!path || !isAbsolute(path)) return;
  try {
    const canonical = realpathSync(path);
    if (statSync(canonical).isDirectory()) return canonical;
  } catch {
    /* unavailable project has no shared-scope authority */
  }
}

/** Match WorkspaceNavigationStore's root/immediate-child model, never a
 * disposable checkout or an arbitrary path submitted by an agent. */
export function registeredChecklistWorkspace(projectPath: string | undefined): string | undefined {
  const project = canonicalDirectory(projectPath);
  if (!project) return;
  const parent = dirname(project);
  const registered = [project, parent].filter((candidate) => {
    if (candidate === dirname(candidate)) return false;
    const marker = join(candidate, WORKSPACE_MARKER);
    try {
      if (
        !lstatSync(join(candidate, '.koryphaios')).isDirectory() ||
        !existsSync(marker) ||
        !lstatSync(marker).isFile() ||
        statSync(marker).size > 4096
      )
        return false;
      return JSON.parse(readFileSync(marker, 'utf8')).workspace === true;
    } catch {
      return false;
    }
  });
  // A project registered as a workspace inside another registered workspace
  // has ambiguous membership without durable per-chat workspace provenance.
  // Refuse shared workspace access rather than guess and expose either group.
  return registered.length === 1 ? registered[0] : undefined;
}

/** Durable session identity is authoritative even when the user changes tabs.
 * A missing or unavailable project does not confer project/workspace access. */
export async function checklistContext(
  sessionId: string | undefined,
  userId = LOCAL_USER_ID,
): Promise<ChecklistContext> {
  if (!sessionId?.trim()) throw new ValidationError('Select a chat before accessing checklists.');
  const session = await db.query.sessions.findFirst({ where: eq(sessions.id, sessionId) });
  if (!session || (session.userId ?? LOCAL_USER_ID) !== userId)
    throw new NotFoundError('Session', sessionId);
  const projectPath = canonicalDirectory(session.workingDirectory ?? undefined);
  return {
    sessionId: session.id,
    principalId: session.userId ?? LOCAL_USER_ID,
    archived: !!session.archivedAt,
    projectPath,
    workspacePath: registeredChecklistWorkspace(projectPath),
  };
}

export function checklistVisibleTo(
  checklist: Pick<
    Checklist,
    'scope' | 'sessionId' | 'projectPath' | 'workspacePath' | 'ownerUserId'
  >,
  context: ChecklistContext,
): boolean {
  // An authenticated context may read its exact legacy private chat records,
  // because the durable session itself proves ownership. There is no equally
  // safe inference for historical shared records lacking a principal.
  if (
    !context.principalId ||
    (checklist.ownerUserId && checklist.ownerUserId !== context.principalId)
  )
    return false;
  if (checklist.scope === 'session')
    return !!context.sessionId && checklist.sessionId === context.sessionId;
  if (!checklist.ownerUserId) return false;
  if (checklist.scope === 'project')
    return !!context.projectPath && checklist.projectPath === context.projectPath;
  if (checklist.scope === 'workspace')
    return !!context.workspacePath && checklist.workspacePath === context.workspacePath;
  return false;
}

/** No implicit shared scope and no model-provided ownership paths. */
export function checklistCreationScope(
  scope: ChecklistScope | undefined,
  context: ChecklistContext,
) {
  const chosen = scope ?? 'session';
  if (!context.principalId) throw new ValidationError('Work artifact principal is unavailable.');
  if (context.archived)
    throw new ValidationError('Recover the archived chat before creating a work artifact.');
  const ownerUserId = context.principalId;
  if (chosen === 'session' && context.sessionId)
    return { scope: chosen, sessionId: context.sessionId, ownerUserId } as const;
  if (chosen === 'project' && context.projectPath)
    return { scope: chosen, projectPath: context.projectPath, ownerUserId } as const;
  if (chosen === 'workspace' && context.workspacePath)
    return { scope: chosen, workspacePath: context.workspacePath, ownerUserId } as const;
  throw new ValidationError(
    'Work artifact scope has no registered owning chat, project, or workspace.',
  );
}

// The immutable ownership graph is identical across checklist and Goal artifacts.
export const artifactContext = checklistContext;
export const artifactVisibleTo = checklistVisibleTo;
export const artifactCreationScope = checklistCreationScope;
