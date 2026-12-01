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
    runStateStore.getPhase(sessionId) === 'cancelled' ||
    runStateStore.isStoppedByUser(sessionId)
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

/** The one price string for a session. The sidebar row and its
 *  tracked-spend popover both render this, so a session can never show a
 *  row price that disagrees with its own breakdown. */
export function billingSummaryLabel(
  summary: SessionBillingSummary | null | undefined,
): string {
  if (!summary) return '';
  if (!summary.hasMeteredUsage && summary.hasSubscriptionUsage) return formatUsd(0);
  if (summary.hasMeteredUsage && !summary.hasKnownCost) return USD_UNKNOWN;
  return formatUsd(summary.spendUsd ?? summary.spendCents / 100);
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
  if ((session.totalTokensIn ?? 0) > 0 || (session.totalTokensOut ?? 0) > 0)
    return USD_UNKNOWN;
  return '';
}
