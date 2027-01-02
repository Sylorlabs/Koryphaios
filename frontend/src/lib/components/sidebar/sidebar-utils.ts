import type { AgentStatus, Session } from '@koryphaios/shared';
import { goalStore } from '$lib/stores/goals.svelte';
import { runStateStore } from '$lib/stores/run-state.svelte';
import { formatUsd, USD_UNKNOWN } from '$lib/utils/usd';
import { isActiveGoal } from '$lib/utils/goal-actions';
import type { ProjectSessionGroup, SessionBillingSummary } from './types';

export const DEFAULT_SESSION_TITLE = 'New Session';

export function isNamingSession(session: Session): boolean {
  return session.title.trim() === DEFAULT_SESSION_TITLE;
}

// A chat the user stopped (or whose run was cancelled) is not a completed
// run. The done-linger reverts legacy terminal icons to idle, but a user
// stop mutates phase directly and a canonical cancelled snapshot never
// reverts — so without this check a stopped chat wears the done checkmark
// forever.
export function isSessionStopped(sessionId: string): boolean {
  return (
    runStateStore.getPhase(sessionId) === 'cancelled' || runStateStore.isStoppedByUser(sessionId)
  );
}

export function statusLabel(status: AgentStatus): string {
  const labels: Record<AgentStatus, string> = {
    idle: 'Idle',
    thinking: 'Thinking',
    analyzing: 'Analyzing',
    tool_calling: 'Terminal running',
    streaming: 'Responding',
    verifying: 'Verifying',
    compacting: 'Compacting context',
    waiting_user: 'Waiting for you',
    waiting: 'Waiting',
    error: 'Failed',
    done: 'Completed',
    reading: 'Reading files',
    writing: 'Writing files',
    searching: 'Searching',
    criticizing: 'Reviewing',
  };
  return labels[status];
}

export function statusColor(status: AgentStatus): string {
  if (status === 'done') return 'var(--color-success)';
  if (status === 'error') return 'var(--color-error)';
  if (status === 'waiting' || status === 'waiting_user') return 'var(--color-accent)';
  return 'var(--color-text-muted)';
}

export function projectStatusText(project: ProjectSessionGroup): string {
  if (project.runningCount > 0) return `${project.runningCount} running`;
  if (project.failedCount > 0) return `${project.failedCount} failed`;
  if (project.compactingCount > 0) return `${project.compactingCount} compacting`;
  return `${project.sessions.length} ${project.sessions.length === 1 ? 'chat' : 'chats'}`;
}

export function goalsForSession(sessionId: string) {
  return goalStore.goals.filter(
    (goal) => isActiveGoal(goal) && goal.execution?.sessionId === sessionId,
  );
}

export function projectIconMenuId(path: string): string {
  return `project-icon-menu-${path.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
}

export function workspaceIconMenuId(path: string): string {
  return `workspace-icon-menu-${path.replace(/[^a-zA-Z0-9_-]/g, '-')}`;
}

export type DropEdge = 'before' | 'after';

/** Which side of a row the pointer is over: the top half inserts before it,
 *  the bottom half inserts after it. */
export function dropEdgeForPointer(
  clientY: number,
  top: number,
  height: number,
): DropEdge {
  return clientY < top + height / 2 ? 'before' : 'after';
}

/**
 * Reorder `draggedId` next to `targetId` on the requested side.
 *
 * `savedOrder` is the persisted preference and may be stale: items created
 * since it was written are missing, and items deleted since are still in it.
 * Reconciling against `liveIds` first is what makes a drop involving a new
 * item actually move it instead of silently doing nothing. Returns null when
 * either id is unknown or the drop is a no-op. Inputs are never mutated.
 */
export function reorderIdsByEdge(
  liveIds: readonly string[],
  savedOrder: readonly string[],
  draggedId: string,
  targetId: string,
  edge: DropEdge,
  options?: { unorderedFirst?: boolean },
): string[] | null {
  if (draggedId === targetId) return null;
  const known = new Set(liveIds);
  const saved = savedOrder.filter((id) => known.has(id));
  const missing = liveIds.filter((id) => !savedOrder.includes(id));
  const base = savedOrder.length
    ? options?.unorderedFirst
      ? [...missing, ...saved]
      : [...saved, ...missing]
    : [...liveIds];
  const fromIdx = base.indexOf(draggedId);
  if (fromIdx === -1 || base.indexOf(targetId) === -1) return null;
  base.splice(fromIdx, 1);
  let insertIdx = base.indexOf(targetId);
  if (edge === 'after') insertIdx += 1;
  base.splice(insertIdx, 0, draggedId);
  return base;
}

/**
 * The chat order after dragging `draggedId` onto `targetId`.
 *
 * `savedOrder` is the persisted preference and may be stale: chats created
 * since it was written are missing, and chats deleted since are still in it.
 * Reconciling against `liveIds` first is what makes a drop involving a new
 * chat actually move it instead of silently doing nothing. Returns null when
 * either chat is unknown, so the caller can leave the order untouched.
 *
 * The dragged chat takes the target's slot: dragging downward lands it just
 * below the target, dragging upward lands it just above, which is how a
 * sortable list reads. Inputs are never mutated.
 */
export function reorderChatIds(
  liveIds: readonly string[],
  savedOrder: readonly string[],
  draggedId: string,
  targetId: string,
): string[] | null {
  if (draggedId === targetId) return null;
  const known = new Set(liveIds);
  // Chats missing from the saved order are shown first (newest first).
  const base = savedOrder.length
    ? [
        ...liveIds.filter((id) => !savedOrder.includes(id)),
        ...savedOrder.filter((id) => known.has(id)),
      ]
    : [...liveIds];
  const fromIdx = base.indexOf(draggedId);
  const toIdx = base.indexOf(targetId);
  if (fromIdx === -1 || toIdx === -1) return null;
  return reorderIdsByEdge(
    liveIds,
    savedOrder,
    draggedId,
    targetId,
    fromIdx < toIdx ? 'after' : 'before',
    { unorderedFirst: true },
  );
}

/** The one actual-money price string for a session. The sidebar row and the
 *  Recorded column of its hover popover both render this, so a session can
 *  never show a row price that disagrees with its own breakdown. */
export function billingSummaryLabel(summary: SessionBillingSummary | null | undefined): string {
  if (!summary) return '';
  if (!summary.hasMeteredUsage && (summary.hasSubscriptionUsage || summary.hasApiEquivalent)) {
    return formatUsd(0);
  }
  if (summary.hasMeteredUsage && !summary.hasKnownCost) return USD_UNKNOWN;
  return formatUsd(summary.spendUsd ?? summary.spendCents / 100);
}

/** Unified API-equivalent figure for a session (metered + custom equivalent + CLI). */
export function billingApiEquivalentLabel(
  summary: SessionBillingSummary | null | undefined,
): string {
  if (!summary) return '—';
  if (summary.hasApiEquivalent || (summary.apiEquivalentUsd ?? 0) > 0) {
    return formatUsd(summary.apiEquivalentUsd ?? 0);
  }
  if (summary.hasKnownCost) {
    return formatUsd(summary.spendUsd ?? summary.spendCents / 100);
  }
  return '—';
}

export function sessionCostLabel(
  sessionBilling: Record<string, SessionBillingSummary>,
  session: Session,
): string {
  const summary = sessionBilling[session.id];
  if (summary) return billingSummaryLabel(summary);
  // Pre-ledger fallback only: printed until the first poll lands. It is a
  // different accumulator (`messages.cost`) so it must never be shown beside a
  // ledger price; nothing else in this component reads `totalCost`.
  if (session.totalCost > 0) return formatUsd(session.totalCost);
  if ((session.totalTokensIn ?? 0) > 0 || (session.totalTokensOut ?? 0) > 0) return USD_UNKNOWN;
  return '';
}
