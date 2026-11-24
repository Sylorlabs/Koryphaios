// Sidebar lineage: forks and agent-created chats nest under the chat they came
// from. Nesting only ever happens inside the list it is given, and the sidebar
// passes one project's chats at a time, so a chat never nests across projects.

import type { Session } from '@koryphaios/shared';

export type LineageKind = 'fork' | 'agent';

type LineageSession = Pick<
  Session,
  'id' | 'forkedFromSessionId' | 'createdByAgent' | 'workingDirectory'
>;

/** Why this chat sits under another one, or null for an original chat. */
export function lineageKind(session: LineageSession): LineageKind | null {
  if (session.forkedFromSessionId) return 'fork';
  if (session.createdByAgent?.sessionId) return 'agent';
  return null;
}

/** The chat this one nests under: the fork source, else the creating chat. */
export function lineageParentId(session: LineageSession): string | null {
  return session.forkedFromSessionId || session.createdByAgent?.sessionId || null;
}

export interface LineageRow<T extends LineageSession> {
  session: T;
  depth: number;
  kind: LineageKind | null;
  /** Direct children shown (or hidden) under this row. */
  childCount: number;
  collapsed: boolean;
}

/** Deepest nesting drawn. Deeper chains stay at this indent so a long fork chain
 *  cannot push titles out of a narrow sidebar. */
export const MAX_LINEAGE_DEPTH = 3;

/**
 * Flatten a list of chats into display rows with children under their parent.
 *
 * - A parent must be in the same list; otherwise the chat is a root. A parent in
 *   another project folder therefore never adopts it.
 * - A parent and child must share a working directory, so a list that mixes
 *   folders (search results, pinned chats) still never nests across projects.
 * - Siblings keep the order they had in the input.
 * - Rows under a collapsed parent are omitted.
 * - A lineage cycle (corrupt data) is broken: every chat appears exactly once.
 */
export function buildLineageRows<T extends LineageSession>(
  sessions: readonly T[],
  collapsedIds: ReadonlySet<string> = new Set(),
): LineageRow<T>[] {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const children = new Map<string, T[]>();
  const roots: T[] = [];

  const parentOf = (session: T): T | null => {
    const parentId = lineageParentId(session);
    if (!parentId || parentId === session.id) return null;
    const parent = byId.get(parentId);
    if (!parent) return null;
    if ((parent.workingDirectory ?? '') !== (session.workingDirectory ?? '')) return null;
    return parent;
  };

  for (const session of sessions) {
    const parent = parentOf(session);
    if (!parent) {
      roots.push(session);
      continue;
    }
    const list = children.get(parent.id);
    if (list) list.push(session);
    else children.set(parent.id, [session]);
  }

  const rows: LineageRow<T>[] = [];
  const placed = new Set<string>();

  const visit = (session: T, depth: number, hidden: boolean) => {
    if (placed.has(session.id)) return;
    placed.add(session.id);
    const kids = children.get(session.id) ?? [];
    const collapsed = collapsedIds.has(session.id);
    if (!hidden) {
      rows.push({
        session,
        depth: Math.min(depth, MAX_LINEAGE_DEPTH),
        kind: lineageKind(session),
        childCount: kids.length,
        collapsed,
      });
    }
    for (const child of kids) visit(child, depth + 1, hidden || collapsed);
  };

  for (const root of roots) visit(root, 0, false);
  // Anything not reached from a root is part of a cycle. Show it as a root.
  for (const session of sessions) visit(session, 0, false);
  return rows;
}
